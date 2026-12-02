import net from 'node:net';
import tls from 'node:tls';
import { EventEmitter } from 'node:events';
import { generate, parser as mqttParser, type Packet } from 'mqtt-packet';
import { logger } from '../shared/log.ts';

const log = logger('mqtt');

export type MqttConfig = { host: string; port: number; ssl?: boolean; username?: string; password?: string; clientId: string };

/**
 * Minimal MQTT 3.1.1 publisher: connect with a Last Will, publish (QoS 0/1,
 * retained), keepalive, reconnect with backoff. Nothing else is needed for HA
 * MQTT Discovery. Credentials stay in this process.
 */
export class MqttPublisher extends EventEmitter {
  private sock: net.Socket | null = null;
  private connected = false;
  private retry = 0;
  private timer: NodeJS.Timeout | null = null;
  private ping: NodeJS.Timeout | null = null;
  private msgId = 1;
  private stopped = false;
  private readonly cfg: MqttConfig;
  private readonly will: { topic: string; payload: string };

  constructor(cfg: MqttConfig, will: { topic: string; payload: string }) {
    super();
    this.cfg = cfg;
    this.will = will;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.ping) clearInterval(this.ping);
    if (this.sock && this.connected) {
      try {
        this.sock.write(generate({ cmd: 'disconnect' } as Packet));
      } catch {
        /* ignore */
      }
    }
    this.sock?.destroy();
  }

  private connect(): void {
    if (this.stopped) return;
    const opts = { host: this.cfg.host, port: this.cfg.port };
    const sock = this.cfg.ssl ? tls.connect({ ...opts, servername: this.cfg.host }) : net.connect(opts);
    this.sock = sock;
    const p = mqttParser({ protocolVersion: 4 });
    p.on('packet', (pkt: Packet) => {
      if (pkt.cmd === 'connack') {
        const rc = (pkt as { returnCode?: number }).returnCode ?? 0;
        if (rc !== 0) {
          log.warn(`broker refused connection (code ${rc})`);
          sock.destroy();
          return;
        }
        this.connected = true;
        this.retry = 0;
        log.info(`connected to ${this.cfg.host}:${this.cfg.port}`);
        this.ping = setInterval(() => sock.write(generate({ cmd: 'pingreq' } as Packet)), 30_000);
        this.ping.unref?.();
        this.emit('connect');
      }
    });
    p.on('error', (err: Error) => log.warn('parse error', err.message));
    sock.on("data", (d: Buffer) => p.parse(d));
    sock.on('connect', () => {
      sock.write(
        generate({
          cmd: 'connect',
          protocolId: 'MQTT',
          protocolVersion: 4,
          clean: true,
          clientId: this.cfg.clientId,
          keepalive: 60,
          ...(this.cfg.username ? { username: this.cfg.username } : {}),
          ...(this.cfg.password ? { password: Buffer.from(this.cfg.password) } : {}),
          will: { topic: this.will.topic, payload: Buffer.from(this.will.payload), qos: 1, retain: true },
        } as Packet),
      );
    });
    sock.setTimeout(90_000, () => sock.destroy());
    sock.on('error', (err) => log.debug('socket error', err.message));
    sock.on('close', () => {
      const was = this.connected;
      this.connected = false;
      if (this.ping) clearInterval(this.ping);
      this.ping = null;
      if (was) this.emit('disconnect');
      if (this.stopped) return;
      const delay = Math.min(300_000, 2_000 * 2 ** this.retry++);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.connect();
      }, delay);
      this.timer.unref?.();
    });
  }

  publish(topic: string, payload: string, opts: { retain?: boolean; qos?: 0 | 1 } = {}): boolean {
    if (!this.connected || !this.sock) return false;
    const qos = opts.qos ?? 0;
    const pkt = { cmd: 'publish', topic, payload: Buffer.from(payload), qos, retain: !!opts.retain, dup: false, ...(qos ? { messageId: this.nextId() } : {}) } as Packet;
    return this.sock.write(generate(pkt));
  }

  private nextId(): number {
    this.msgId = (this.msgId % 65535) + 1;
    return this.msgId;
  }
}
