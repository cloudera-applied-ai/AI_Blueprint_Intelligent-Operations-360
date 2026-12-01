'use strict';

/**
 * /api/export — the change feed, for the NiFi flow in
 * theme-park-application/cdp/nifi. Ingest-token scope only.
 *
 * The NiFi loop is three calls:
 *
 *   GET  /api/export/next?consumer=cdf&limit=5000
 *        200: a JSON array of rows, with the batch described in headers
 *             x-export-table, x-export-topic, x-export-cursor, x-export-count,
 *             x-export-more. 204: nothing new anywhere.
 *   (publish the rows to Kafka topic <prefix>.<x-export-topic>)
 *   POST /api/export/commit?consumer=cdf&table=<x-export-table>&cursor=<x-export-cursor>
 *
 * Header names are lowercase on purpose: NiFi turns response headers into
 * attributes by name, and anything that speaks HTTP/2 on the way lowercases
 * them anyway.
 *
 * Every row carries `_op` ('u' upsert, 'd' delete), `_key` (the Kafka key) and
 * `change_seq` (version order), plus the table's own columns.
 *
 *   POST /api/export/query  {"sql": "SELECT ..."}  ->  {"rows": [...], "truncated": false}
 *        One read-only statement over the exported tables, for the
 *        application's analytics (src/db/warehouse.js).
 */

const express = require('express');
const { ChangeFeed, parseCursor } = require('../db/change-feed');

function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function consumerOf(req, res) {
  const consumer = String(req.query.consumer || '');
  if (!ChangeFeed.validConsumer(consumer)) {
    res.status(400).json({ error: 'consumer is required: 1-64 of A-Z a-z 0-9 _ . -' });
    return null;
  }
  return consumer;
}

function sendError(res, err, next) {
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message });
  return next(err);
}

function buildExportRouter({ feed, warehouse = null }) {
  const router = express.Router();

  // Read-only SQL for the application's analytics (src/db/warehouse.js).
  // Answers 503 when the reader role could not be set up.
  router.post('/query', asyncRoute(async (req, res, next) => {
    if (!warehouse) return res.status(503).json({ error: 'the warehouse reader is not enabled' });
    try {
      const { rows, truncated, ms } = await warehouse.query(req.body && req.body.sql);
      res.set({ 'x-query-ms': String(ms), 'x-query-truncated': String(truncated), 'Cache-Control': 'no-store' });
      res.json({ rows, truncated });
    } catch (err) {
      if (err.status === 503) return res.status(503).json({ error: err.message });
      sendError(res, err, next);
    }
  }));

  router.get('/query/status', (req, res) => {
    res.json(warehouse ? warehouse.report() : { ready: false, error: 'not enabled' });
  });

  router.get('/tables', (req, res) => {
    res.json({
      tables: ChangeFeed.tables().map((t) => ({
        table: t.table, topic: t.topic, key: t.key, deletes: t.deletes,
      })),
    });
  });

  router.get('/status', asyncRoute(async (req, res) => {
    const consumer = consumerOf(req, res);
    if (!consumer) return;
    res.json(await feed.status(consumer));
  }));

  router.get('/next', asyncRoute(async (req, res) => {
    const consumer = consumerOf(req, res);
    if (!consumer) return;
    const batch = await feed.next(consumer, req.query.limit);
    if (!batch) return res.status(204).end();
    res.set({
      'x-export-table': batch.table,
      'x-export-topic': batch.topic,
      'x-export-cursor': batch.cursor,
      'x-export-count': String(batch.rows.length),
      'x-export-more': String(batch.more),
      'Cache-Control': 'no-store',
    });
    res.json(batch.rows);
  }));

  router.post('/commit', asyncRoute(async (req, res, next) => {
    const consumer = consumerOf(req, res);
    if (!consumer) return;
    try {
      res.json(await feed.commit(consumer, req.query.table, req.query.cursor));
    } catch (err) {
      sendError(res, err, next);
    }
  }));

  router.post('/reset', asyncRoute(async (req, res, next) => {
    const consumer = consumerOf(req, res);
    if (!consumer) return;
    try {
      res.json(await feed.reset(consumer, req.query.table || null));
    } catch (err) {
      sendError(res, err, next);
    }
  }));

  // Stateless read for inspection and tooling: no consumer, no lease.
  router.get('/tables/:table', asyncRoute(async (req, res, next) => {
    const after = parseCursor(req.query.after || '0.0');
    if (!after) return res.status(400).json({ error: 'after must look like <txid>.<seq>' });
    try {
      const batch = await feed.read(req.params.table, after, req.query.limit);
      res.set({ 'x-export-cursor': batch.cursor || '', 'x-export-more': String(batch.more) });
      res.json(batch.rows);
    } catch (err) {
      sendError(res, err, next);
    }
  }));

  return router;
}

module.exports = { buildExportRouter };
