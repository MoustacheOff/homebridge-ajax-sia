import { createHash } from 'node:crypto';

import { GrpcChannel, GrpcError, GrpcStatus, type Metadata, type Stream } from './grpc.js';
import { familyName } from './deviceTypes.js';
import { hostDescription } from './host.js';
import { Message, Writer } from './protobuf.js';
import { totp } from './totp.js';

/** What the hub reports for a space, from `DisplayedSpaceSecurityState`. */
export type SpaceState =
  | 'none' | 'armed' | 'disarmed' | 'night' | 'partial'
  | 'exit-delay' | 'second-stage' | 'two-stage-incomplete' | 'vds' | 'unknown';

const SPACE_STATES: SpaceState[] = [
  'none', 'armed', 'disarmed', 'night', 'partial', 'exit-delay', 'second-stage', 'two-stage-incomplete', 'vds',
];

export interface Space {
  id: string;
  hubId: string;
  name: string;
  state: SpaceState;
  online: boolean;
}

/** A device of the system, as the Ajax app lists it. */
export interface CloudDevice {
  id: string;
  hubId: string;
  name: string;
  /** Number of the device on the hub, which may be the zone SIA reports it with. */
  index: number;
  /** Family such as `motion_protect`, when this version of the plugin knows it. */
  family?: string;
  online: boolean;
  /** The user deactivated it, for good or for now. */
  bypassed: boolean;
  malfunction: boolean;
  tampered: boolean;
  batteryPercent?: number;
  batteryLow?: boolean;
  /** `none`, `weak`, `normal`, `strong` or `disconnected`. */
  signal?: string;
  /** In degrees Celsius, for the devices that measure it. */
  temperature?: number;
}

/** What {@link AjaxCloud.watchDevices} reports. */
export interface DeviceListener {
  /** The devices of the space, whole, each time something about them changed. */
  devices(devices: CloudDevice[]): void;
  /** The stream ended; `error` is unset when Ajax closed it normally. */
  end(error?: CloudError): void;
  /** A message could not be read and was skipped. */
  skipped?(error: Error): void;
}

export type FailureReason =
  | 'invalid-credentials' | 'two-factor-required' | 'account-locked' | 'account-not-confirmed'
  | 'client-rejected' | 'unauthenticated' | 'unavailable' | 'rejected';

export class CloudError extends Error {
  /** @param detail the name Ajax gave to a refused command (`hub_busy`, `illegal_space_security_mode`, ...). */
  constructor(readonly reason: FailureReason, message: string, readonly detail?: string) {
    super(message);
    this.name = 'CloudError';
  }
}

export interface Session {
  token: string;
  userId: string;
}

export interface CloudOptions {
  host: string;
  port: number;
  email: string;
  /** SHA-256 hex digest of the account password, which is what the API expects. */
  passwordHash: string;
  /** Base32 secret of the authenticator app, for accounts with two-factor authentication. */
  totpSecret?: string;
  deviceId: string;
  /** The app version announced to the server. The server refuses versions it has retired. */
  clientVersion: string;
  /** How this client names its device in the list of sessions of the Ajax account. */
  deviceModel?: string;
  /** How this client names its operating system in the list of sessions of the Ajax account. */
  deviceOs?: string;
  timeoutMs?: number;
  /** Replaces the channel; for tests. */
  channel?: GrpcChannel;
}

/** How the client names itself in the list of sessions of the Ajax account, unless the caller says otherwise. */
export const DEFAULT_DEVICE_MODEL = 'Homebridge';

/** The operating system the plugin runs on, named like fastfetch does, e.g. `Debian GNU/Linux bookworm 12.15 aarch64`. */
export const DEFAULT_DEVICE_OS = hostDescription();

export const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

const LOGIN = '/systems.ajax.api.ecosystem.v3.mobilegwsvc.service.login_by_password.LoginByPasswordService/execute';
const LOGIN_TOTP = '/systems.ajax.api.ecosystem.v3.mobilegwsvc.service.login_by_totp.LoginByTotpService/execute';
const FIND_SPACES = '/systems.ajax.api.ecosystem.v3.mobilegwsvc.service.find_user_spaces_with_pagination'
  + '.FindUserSpacesWithPaginationService/execute';
const SECURITY = '/systems.ajax.api.mobile.v2.space.security.SpaceSecurityService';

const STREAM_DEVICES = '/systems.ajax.api.ecosystem.v3.mobilegwsvc.service.stream_light_devices.StreamLightDevicesService/execute';

const LOGOUT = '/systems.ajax.api.ecosystem.v3.mobilegwsvc.service.logout.LogoutService/execute';

const USER_ROLE_USER = 1;

type Command = 'arm' | 'disarm' | 'armToNightMode' | 'disarmFromNightMode';

/** Field number -> name of the error in the `oneof` of each command's failure message. */
const ARM_ERRORS: Record<number, string> = {
  1: 'bad_request', 2: 'space_not_found', 3: 'permission_denied', 4: 'another_transition_is_in_progress',
  5: 'already_in_the_requested_security_state', 6: 'illegal_space_security_mode', 7: 'hub_offline', 8: 'hub_busy',
  9: 'hub_blocked_by_service_provider', 10: 'hub_alarm_reset_required', 11: 'hub_detected_malfunctions',
  12: 'space_locked', 13: 'action_is_limited_in_empty_space', 14: 'hub_not_allowed_to_perform_command',
};
const DISARM_ERRORS: Record<number, string> = {
  1: 'bad_request', 2: 'space_not_found', 3: 'permission_denied', 4: 'another_transition_is_in_progress',
  5: 'already_in_the_requested_security_state', 6: 'illegal_space_security_mode', 7: 'hub_offline', 8: 'hub_busy',
  9: 'space_locked', 10: 'hub_not_allowed_to_perform_command',
};
const COMMAND_ERRORS: Record<Command, Record<number, string>> = {
  arm: ARM_ERRORS,
  armToNightMode: ARM_ERRORS,
  disarm: DISARM_ERRORS,
  disarmFromNightMode: DISARM_ERRORS,
};

/** Failures of the commands above that mean the goal is already reached. */
const BENIGN = new Set(['already_in_the_requested_security_state']);

/**
 * Client for the few Ajax cloud calls needed to read the state of a space and to arm or disarm it.
 *
 * This speaks the protocol of the Ajax mobile apps; it is not an official, supported API.
 */
export class AjaxCloud {
  private readonly channel: GrpcChannel;
  private session?: Session;

  constructor(private readonly options: CloudOptions) {
    this.channel = options.channel ?? new GrpcChannel(`https://${options.host}:${options.port}`);
  }

  restore(session: Session | undefined): void {
    this.session = session;
  }

  get current(): Session | undefined {
    return this.session;
  }

  /** Logs in unless there is a session already. */
  async ensureSession(): Promise<void> {
    if (!this.session) {
      await this.login();
    }
  }

  async login(): Promise<Session> {
    const request = new Writer()
      .string(1, this.options.email)
      .string(2, this.options.passwordHash)
      .varint(3, USER_ROLE_USER);
    const response = Message.decode(await this.call(LOGIN, request.finish(), this.deviceMetadata()));

    const failure = response.message(2);
    if (failure) {
      const [error] = failure.numbers;
      switch (error) {
        case 2:
          return this.loginWithTotp(failure.message(2)?.string(1) ?? '');
        case 3: throw new CloudError('account-not-confirmed', 'The Ajax account is not confirmed');
        case 4: throw new CloudError('account-locked', 'The Ajax account is locked');
        case 5: throw new CloudError('invalid-credentials', 'Invalid Ajax e-mail or password');
        default: throw new CloudError('rejected', `Login refused (error ${error ?? 'unknown'})`);
      }
    }
    return this.acceptSession(response);
  }

  private async loginWithTotp(requestId: string): Promise<Session> {
    if (!this.options.totpSecret) {
      throw new CloudError('two-factor-required', 'This Ajax account uses two-factor authentication: set "totpSecret"');
    }
    const request = new Writer()
      .string(1, this.options.email)
      .varint(2, USER_ROLE_USER)
      .string(3, totp(this.options.totpSecret))
      .string(4, requestId);
    const response = Message.decode(await this.call(LOGIN_TOTP, request.finish(), this.deviceMetadata()));

    const failure = response.message(2);
    if (failure) {
      const [error] = failure.numbers;
      switch (error) {
        case 2: throw new CloudError('account-not-confirmed', 'The Ajax account is not confirmed');
        case 3: throw new CloudError('account-locked', 'The Ajax account is locked');
        case 4: throw new CloudError('invalid-credentials', 'Ajax rejected the two-factor code: check "totpSecret" and the clock');
        default: throw new CloudError('rejected', `Two-factor login refused (error ${error ?? 'unknown'})`);
      }
    }
    return this.acceptSession(response);
  }

  private acceptSession(response: Message): Session {
    const success = response.message(1);
    const token = success?.bytes(1);
    const userId = success?.message(2)?.string(1);
    if (!token?.length || !userId) {
      throw new CloudError('rejected', 'Login succeeded without a session');
    }
    this.session = { token: token.toString('hex'), userId };
    return this.session;
  }

  /** Ends the session on the Ajax side, so it no longer shows in the account's list of sessions. Best effort. */
  async logout(): Promise<void> {
    if (!this.session) {
      return;
    }
    try {
      await this.call(LOGOUT, Buffer.alloc(0), this.sessionMetadata());
    } catch {
      // The session is dropped locally either way; Ajax expires unused sessions on its own.
    } finally {
      this.session = undefined;
    }
  }

  async spaces(): Promise<Space[]> {
    const request = new Writer().varint(1, 100);
    const response = Message.decode(await this.authenticated(FIND_SPACES, request.finish()));
    const success = response.message(1);
    if (!success) {
      throw new CloudError('rejected', 'Ajax refused to list the spaces');
    }
    return success.messages(1).map((space) => ({
      id: space.string(1),
      hubId: space.string(999),
      name: space.message(2)?.string(1) ?? '',
      state: SPACE_STATES[space.varint(3)] ?? 'unknown',
      online: space.varint(998) === 1,
    }));
  }

  /**
   * Lists the devices of a space, with their state. The server streams them; this reads the first message,
   * which is the full list, and hangs up.
   */
  async devices(spaceId: string): Promise<CloudDevice[]> {
    const request = new Writer().string(1, spaceId, true);
    const response = Message.decode(await this.authenticated(STREAM_DEVICES, request.finish(), true));
    const snapshot = response.message(1)?.message(1);
    if (!snapshot) {
      throw new CloudError('rejected', 'Ajax did not send the list of devices');
    }
    return parseDevices(snapshot);
  }

  /**
   * Follows the devices of a space as the Ajax app does: keeps the stream open and reports the whole list each time
   * it changes, the first time with the `Snapshot`. Needs a session (see {@link login}); does not reconnect by itself.
   */
  watchDevices(spaceId: string, listener: DeviceListener): Stream {
    if (!this.session) {
      throw new CloudError('unauthenticated', 'Not logged in to Ajax');
    }
    const book = new DeviceBook();
    let last = '';
    const report = () => {
      const devices = book.list();
      const signature = JSON.stringify(devices);
      if (signature !== last) {
        last = signature;
        listener.devices(devices);
      }
    };

    const request = new Writer().string(1, spaceId, true).finish();
    const stream: Stream = this.channel.stream(STREAM_DEVICES, request, this.sessionMetadata(), {
      message: (payload) => {
        let response: Message;
        try {
          response = Message.decode(payload);
        } catch (error) {
          listener.skipped?.(error as Error);
          return;
        }
        const success = response.message(1);
        if (!success) {
          stream.close();
          listener.end(new CloudError('rejected', 'Ajax refused to stream the devices'));
          return;
        }
        try {
          const snapshot = success.message(1);
          if (snapshot) {
            book.load(snapshot);
            report();
          } else {
            const updates = success.message(2);
            if (updates && book.apply(updates)) {
              report();
            }
          }
        } catch (error) {
          // One update that cannot be read must not end the stream: the next snapshot puts everything right.
          listener.skipped?.(error as Error);
        }
      },
      end: (error) => {
        const reason = error ? translate(error) : undefined;
        if (reason?.reason === 'unauthenticated') {
          // The session is no longer good: the next attempt has to log in again.
          this.session = undefined;
        }
        listener.end(reason);
      },
    });
    return stream;
  }

  /** Sends one arming command. A request to reach the state the space is already in counts as success. */
  async command(spaceId: string, command: Command): Promise<void> {
    const locator = new Writer().string(1, spaceId, true);
    const request = new Writer().message(1, locator);
    const response = Message.decode(await this.authenticated(`${SECURITY}/${command}`, request.finish()));

    const failure = response.message(2);
    if (!failure) {
      return;
    }
    const [error] = failure.numbers;
    const name = (error !== undefined && COMMAND_ERRORS[command][error]) || `error_${error ?? 'unknown'}`;
    if (BENIGN.has(name)) {
      return;
    }
    throw new CloudError('rejected', `Ajax refused "${command}": ${name.replace(/_/g, ' ')}`, name);
  }

  /** @param streaming the call streams: only its first message is wanted. */
  private async authenticated(path: string, message: Buffer, streaming = false): Promise<Buffer> {
    if (!this.session) {
      await this.login();
    }
    try {
      return await this.call(path, message, this.sessionMetadata(), streaming);
    } catch (error) {
      if (!(error instanceof CloudError) || error.reason !== 'unauthenticated') {
        throw error;
      }
    }
    // The session expired: log in again, once.
    await this.login();
    return this.call(path, message, this.sessionMetadata(), streaming);
  }

  private async call(path: string, message: Buffer, metadata: Metadata, streaming = false): Promise<Buffer> {
    try {
      const timeout = this.options.timeoutMs ?? 15_000;
      return streaming
        ? await this.channel.firstMessage(path, message, metadata, timeout)
        : await this.channel.unary(path, message, metadata, timeout);
    } catch (error) {
      if (!(error instanceof GrpcError)) {
        throw error;
      }
      throw translate(error);
    }
  }

  private deviceMetadata(): Metadata {
    return {
      'client-device-id': this.options.deviceId,
      'client-device-model': this.options.deviceModel ?? DEFAULT_DEVICE_MODEL,
      'client-os': this.options.deviceOs ?? DEFAULT_DEVICE_OS,
      'client-version-major': this.options.clientVersion,
      'application-label': 'Ajax',
      'client-device-type': 'MOBILE',
    };
  }

  private sessionMetadata(): Metadata {
    const { token, userId } = this.session!;
    return {
      'client-session-token': token,
      'a911-user-id': userId,
      'client-user-login': this.options.email,
      'client-user-role': 'USER',
      ...this.deviceMetadata(),
    };
  }
}

function translate(error: GrpcError): CloudError {
  if (error.code === GrpcStatus.PERMISSION_DENIED && /blacklist/i.test(error.message)) {
    return new CloudError('client-rejected', 'Ajax no longer accepts this client version: raise "clientVersion"');
  }
  if (error.code === GrpcStatus.UNAUTHENTICATED) {
    return new CloudError('unauthenticated', 'Ajax session expired');
  }
  // Ajax often closes a call with a status and no text; saying so beats ending the sentence on a colon.
  const detail = error.message.trim();
  if (error.code === GrpcStatus.UNAVAILABLE || error.code === GrpcStatus.DEADLINE_EXCEEDED) {
    return new CloudError('unavailable', `Ajax cloud unreachable: ${detail || 'the call ended without a reason'}`);
  }
  return new CloudError('rejected', `Ajax cloud error ${error.code}: ${detail || 'no details'}`);
}

const SIGNALS = ['', 'none', 'weak', 'normal', 'strong', 'disconnected'];
const STATE_OFFLINE = 9;
const UPDATE_REMOVE = 3;

/** Field numbers of `LightDeviceStatus` this client reads. */
const STATUS = { signal: 2, battery: 9, caseDrilling: 19, malfunction: 50, temperature: 73, lidOpened: 82 } as const;

/** What the stream says about one hub device, before it is boiled down to a {@link CloudDevice}. */
interface Raw {
  id: string;
  hubId: string;
  name: string;
  index: number;
  family?: string;
  bypassed: boolean;
  malfunctions: number;
  states: Set<number>;
  /** By the number of the `oneof` case, which is the kind of status. A status that goes away is deleted. */
  statuses: Map<number, Message>;
}

/** Device ids are unique within a hub. */
const key = (hubId: string, id: string): string => `${hubId}/${id}`;

function rawDevice(light: Message | undefined): Raw | undefined {
  const common = light?.message(1)?.message(1);
  const profile = common?.message(1);
  if (!common || !profile) {
    return undefined;
  }
  const raw: Raw = {
    id: profile.string(1),
    hubId: common.string(2),
    name: profile.string(2),
    index: profile.int32(11),
    bypassed: profile.varint(12) === 1,
    malfunctions: profile.varint(7),
    states: new Set(profile.varints(8)),
    statuses: new Map(),
  };
  const family = familyName(common.message(3)?.numbers[0] ?? 0);
  if (family) {
    raw.family = family;
  }
  for (const status of profile.messages(9)) {
    const [kind] = status.numbers;
    if (kind !== undefined) {
      raw.statuses.set(kind, status);
    }
  }
  return raw;
}

function toDevice(raw: Raw): CloudDevice {
  const device: CloudDevice = {
    id: raw.id,
    hubId: raw.hubId,
    name: raw.name,
    index: raw.index,
    online: !raw.states.has(STATE_OFFLINE),
    bypassed: raw.bypassed,
    malfunction: raw.malfunctions > 0,
    tampered: false,
  };
  if (raw.family) {
    device.family = raw.family;
  }
  for (const [kind, status] of raw.statuses) {
    switch (kind) {
      case STATUS.battery: {
        const battery = status.message(kind)!;
        // 1 is "ok"; the other states are the battery asking for attention, from a warning to an error.
        device.batteryPercent = battery.varint(2);
        device.batteryLow = battery.varint(1) > 1;
        break;
      }
      case STATUS.signal:
        device.signal = SIGNALS[status.message(kind)?.varint(1) ?? 0] || undefined;
        break;
      case STATUS.temperature:
        device.temperature = status.message(kind)!.int32(1);
        break;
      case STATUS.lidOpened:
      case STATUS.caseDrilling:
        device.tampered = true;
        break;
      case STATUS.malfunction:
        device.malfunction = true;
        break;
    }
  }
  return device;
}

/**
 * The hub devices of a space as the stream of devices describes them: a `Snapshot` first, then updates that
 * add or remove a status, change the states or the malfunctions, or replace a device.
 */
export class DeviceBook {
  private readonly devices = new Map<string, Raw>();

  /** Replaces everything with the `Snapshot`. Only the hub devices matter here. */
  load(snapshot: Message): void {
    this.devices.clear();
    for (const light of snapshot.messages(1)) {
      const raw = rawDevice(light);
      if (raw) {
        this.devices.set(key(raw.hubId, raw.id), raw);
      }
    }
  }

  /** Applies an `Updates` message. Returns whether a device of the hub was touched. */
  apply(updates: Message): boolean {
    let touched = false;
    for (const update of updates.messages(1)) {
      const identity = update.message(1)?.message(1);
      const id = key(identity?.string(2) ?? '', identity?.string(1) ?? '');
      const [kind] = update.numbers.filter((field) => field !== 1);

      if (kind === 2) {
        const replacement = update.message(2)!;
        if (replacement.varint(2) === UPDATE_REMOVE) {
          touched = this.devices.delete(id) || touched;
          continue;
        }
        const raw = rawDevice(replacement.message(1));
        if (raw) {
          this.devices.set(key(raw.hubId, raw.id), raw);
          touched = true;
        }
        continue;
      }

      const raw = this.devices.get(id);
      if (!raw) {
        continue;
      }
      if (kind === 3) {
        const change = update.message(3)!;
        const status = change.message(1);
        const [statusKind] = status?.numbers ?? [];
        if (status && statusKind !== undefined) {
          if (change.varint(2) === UPDATE_REMOVE) {
            raw.statuses.delete(statusKind);
          } else {
            raw.statuses.set(statusKind, status);
          }
          touched = true;
        }
      } else if (kind === 4) {
        raw.malfunctions = update.varint(4);
        touched = true;
      } else if (kind === 5) {
        const change = update.message(5)!;
        if (change.varint(2) === UPDATE_REMOVE) {
          raw.states.delete(change.varint(1));
        } else {
          raw.states.add(change.varint(1));
        }
        touched = true;
      }
    }
    return touched;
  }

  list(): CloudDevice[] {
    return [...this.devices.values()].map(toDevice);
  }
}

/** Reads the `Snapshot` of the stream of devices: one `LightDevice` per device, of which only the hub devices matter here. */
export function parseDevices(snapshot: Message): CloudDevice[] {
  const book = new DeviceBook();
  book.load(snapshot);
  return book.list();
}
