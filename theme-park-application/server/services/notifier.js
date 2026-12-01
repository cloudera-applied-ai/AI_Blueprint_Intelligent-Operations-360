'use strict';

/**
 * Notifications for agent findings.
 *
 * The original's email path could never have worked: it called
 * `nodemailer.createTransporter`, and the API is `createTransport`. The typo
 * threw on every send and the error was logged rather than surfaced, so email
 * notifications appeared configured and silently did nothing.
 *
 * Both channels are optional and degrade to a no-op with a warning, rather than
 * failing an agent run.
 */

const config = require('../config');

class Notifier {
  constructor() {
    this.slack = null;
    this.mailer = null;
    this.stats = { slackSent: 0, emailSent: 0, errors: 0 };
  }

  async initialize() {
    if (config.notifications.slackToken) {
      try {
        const { WebClient } = require('@slack/web-api');
        this.slack = new WebClient(config.notifications.slackToken);
        const auth = await this.slack.auth.test();
        console.log(`Slack: connected as ${auth.user}`);
      } catch (err) {
        console.error('Warning: Slack init failed:', err.message);
        this.slack = null;
      }
    }

    if (config.notifications.smtpUrl) {
      try {
        const nodemailer = require('nodemailer');
        // createTransport, not createTransporter.
        this.mailer = nodemailer.createTransport(config.notifications.smtpUrl);
        await this.mailer.verify();
        console.log('SMTP: verified');
      } catch (err) {
        console.error('Warning: SMTP init failed:', err.message);
        this.mailer = null;
      }
    }

    if (!this.slack && !this.mailer) {
      console.log('No notification channels configured');
    }
    return true;
  }

  /** Send an agent finding to whichever channels are configured. */
  async notify(record) {
    const results = [];
    if (this.slack) results.push(await this.sendSlack(record).catch(this.swallow('slack')));
    if (this.mailer) results.push(await this.sendEmail(record).catch(this.swallow('email')));
    return results.filter(Boolean);
  }

  swallow(channel) {
    return (err) => {
      this.stats.errors += 1;
      console.error(`Warning: ${channel} notification failed:`, err.message);
      return null;
    };
  }

  async sendSlack(record) {
    if (!config.notifications.slackChannel) {
      throw new Error('SLACK_CHANNEL is not set');
    }
    const tag = `[${record.severity || 'ALERT'}]`;
    const actions = (record.actions || [])
      .map((a) => `• ${a.action}${a.outcome ? ` — ${a.outcome} (d20 ${a.diceRoll})` : ''}${a.error ? ` — failed: ${a.error}` : ''}`)
      .join('\n');

    await this.slack.chat.postMessage({
      channel: config.notifications.slackChannel,
      text: `${tag} ${record.agentName}: ${record.summary}`,
      blocks: [
        {
          type: 'header',
          text: { type: 'plain_text', text: `${tag} ${record.agentName}` },
        },
        {
          type: 'section',
          text: { type: 'mrkdwn', text: `*${record.severity}* — ${record.summary}` },
        },
        ...(actions ? [{ type: 'section', text: { type: 'mrkdwn', text: `*Actions*\n${actions}` } }] : []),
        {
          type: 'context',
          elements: [{ type: 'mrkdwn', text: `${record.at}${record.dryRun ? ' · dry run' : ''}` }],
        },
      ],
    });

    this.stats.slackSent += 1;
    return { channel: 'slack', sent: true };
  }

  async sendEmail(record) {
    if (config.notifications.emailTo.length === 0) {
      throw new Error('EMAIL_TO is not set');
    }
    const actions = (record.actions || [])
      .map((a) => `  - ${a.action}${a.outcome ? ` (${a.outcome}, d20 ${a.diceRoll})` : ''}`)
      .join('\n');

    await this.mailer.sendMail({
      from: config.notifications.emailFrom || 'themepark-agents@localhost',
      to: config.notifications.emailTo.join(', '),
      subject: `[${record.severity}] ${record.agentName}`,
      text: [
        record.summary,
        '',
        'Actions taken:',
        actions || '  (none)',
        '',
        `Metrics: ${JSON.stringify(record.metrics || {})}`,
        `At: ${record.at}${record.dryRun ? ' (dry run)' : ''}`,
      ].join('\n'),
    });

    this.stats.emailSent += 1;
    return { channel: 'email', sent: true };
  }

  report() {
    return {
      slack: Boolean(this.slack),
      email: Boolean(this.mailer),
      ...this.stats,
    };
  }
}

module.exports = { Notifier };
