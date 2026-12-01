'use strict';

/**
 * WebSocket broadcast hub.
 *
 * Preserves the original's message envelope `{ type, data }` and its nine live
 * message types, so the existing frontend WebSocketContext needs no protocol
 * change. Three behaviours differ:
 *
 *   * One state payload on connect, not two. The original sent `full_update`
 *     and then `initial_data` with an identical body, doubling connect-time
 *     bandwidth; the frontend only ever handled `initial_data`.
 *
 *   * Every broadcast goes through one path. The original's `simulationReset`
 *     iterated `wss.clients` directly instead of the tracked connection set, so
 *     it bypassed the dead-socket pruning every other message used.
 *
 *   * Protocol-level ping frames rather than an application-level JSON ping.
 *     The original sent `{type:'ping'}` as a message every 60s; `ws` has
 *     heartbeats built in, and a JSON ping cannot detect a half-open socket.
 */

const { WebSocketServer } = require('ws');

/** Live message types. The frontend has a handler for each of these. */
const MESSAGE_TYPES = [
  'initial_data',
  'movement_updates',
  'park_state_update',
  'recent_movements',
  'weather_update',
  'new_purchases',
  'new_visitors',
  'new_social_posts',
  'sentiment_update',
  'iot_anomalies',
  'simulation_reset',
];

const HEARTBEAT_MS = 30_000;

class BroadcastHub {
  /**
   * @param {object} opts
   * @param {(req) => {ok: boolean, status?: number, error?: string}} [opts.authorize]
   *   checked on the upgrade request; a refusal answers with its HTTP status.
   */
  constructor({ server, getInitialState, authorize = null }) {
    this.wss = new WebSocketServer({
      server,
      path: '/ws',
      verifyClient: authorize
        ? (info, done) => {
          const result = authorize(info.req);
          if (result.ok) return done(true);
          return done(false, result.status, result.error);
        }
        : undefined,
    });
    this.getInitialState = getInitialState;
    this.connections = new Set();
    this.heartbeat = null;
    this.stats = { connectionsOpened: 0, messagesSent: 0 };

    this.wss.on('connection', (socket, req) => this.onConnection(socket, req));

    // The WebSocketServer attaches to the http server before listen(), and ws
    // re-emits the http server's errors. Without a handler here, a failed bind
    // (EADDRINUSE) surfaces as an unhandled 'error' event and crashes the
    // process outright instead of reaching the startup-failure path.
    this.wss.on('error', (err) => {
      console.error('Warning: WebSocket server error:', err.message);
    });

    this.startHeartbeat();
  }

  async onConnection(socket, req) {
    this.connections.add(socket);
    this.stats.connectionsOpened += 1;
    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });

    const peer = req.socket.remoteAddress;
    console.log(`WS client connected (${this.connections.size} open) from ${peer}`);

    socket.on('close', () => {
      this.connections.delete(socket);
      console.log(`WS client disconnected (${this.connections.size} open)`);
    });

    socket.on('error', (err) => {
      console.error('Warning: WS client error:', err.message);
      this.connections.delete(socket);
    });

    socket.on('message', (raw) => this.onMessage(socket, raw));

    // Single initial payload.
    try {
      const state = await this.getInitialState();
      this.send(socket, 'initial_data', state);
    } catch (err) {
      console.error('Warning: Failed to send initial state:', err.message);
    }
  }

  onMessage(socket, raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      // Client sent something that is not JSON. Ignore rather than throw —
      // an unhandled parse error here would take the process down.
      return;
    }

    if (msg.type === 'ping') {
      this.send(socket, 'pong', { timestamp: new Date().toISOString() });
      return;
    }
    if (msg.type === 'request_initial_data') {
      this.getInitialState()
        .then((state) => this.send(socket, 'initial_data', state))
        .catch((err) => console.error('Warning: request_initial_data failed:', err.message));
    }
    // Anything else is ignored; this service takes commands over REST, not WS.
  }

  send(socket, type, data) {
    if (socket.readyState !== socket.OPEN) return false;
    socket.send(JSON.stringify({ type, data }));
    this.stats.messagesSent += 1;
    return true;
  }

  /** Broadcast to every open socket, pruning any that have died. */
  broadcast(type, data) {
    if (this.connections.size === 0) return 0;
    const payload = JSON.stringify({ type, data });
    let sent = 0;
    for (const socket of this.connections) {
      if (socket.readyState === socket.OPEN) {
        socket.send(payload);
        sent += 1;
      } else {
        this.connections.delete(socket);
      }
    }
    this.stats.messagesSent += sent;
    return sent;
  }

  startHeartbeat() {
    this.heartbeat = setInterval(() => {
      for (const socket of this.connections) {
        if (socket.isAlive === false) {
          // Missed the previous round trip: half-open, terminate it.
          this.connections.delete(socket);
          socket.terminate();
          continue;
        }
        socket.isAlive = false;
        socket.ping();
      }
    }, HEARTBEAT_MS);
    // Never hold the event loop open on account of the heartbeat.
    this.heartbeat.unref();
  }

  get clientCount() {
    return this.connections.size;
  }

  async close() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const socket of this.connections) {
      socket.close(1001, 'Server shutting down');
    }
    this.connections.clear();
    await new Promise((resolve) => this.wss.close(resolve));
  }
}

module.exports = { BroadcastHub, MESSAGE_TYPES };
