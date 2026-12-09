import type { API, Characteristic, PlatformAccessory, Service, WithUUID } from 'homebridge';

import type { AjaxModel, AlarmKind, ZoneState } from '../ajax/model.js';
import type { CloudDevice } from '../cloud/ajax.js';
import { displayFamily } from '../cloud/deviceTypes.js';
import { hasFourNumbers, rememberFirmware } from './firmware.js';
import type { DeviceConfig, ZoneType } from '../config.js';
import { PLUGIN_VERSION } from '../settings.js';

export type ZoneContext = {
  zone: number;
  type: ZoneType;
  /** Created from the Ajax account rather than from the configuration. */
  discovered?: boolean;
  /** Last firmware read from the Ajax account, shown right after a restart, before it is read again. */
  firmware?: string;
};

export interface ZoneOptions {
  /** Add a temperature sensor when the Ajax account reports a temperature for the detector. */
  temperature?: boolean;
  /** The firmware is read from the Ajax account: show the last one read rather than the typed one. */
  firmware?: boolean;
}

type ServiceClass = WithUUID<new (displayName?: string, subtype?: string) => Service>;
type CharacteristicClass = WithUUID<{ new (): Characteristic }>;

interface Binding {
  service: ServiceClass;
  characteristic: CharacteristicClass;
  /** Which alarm family of the model drives this sensor. */
  /** What the zone's state raises. Unset for a device that detects nothing (a siren, a keyfob). */
  source?: 'intrusion' | 'fire' | 'water' | 'gas';
  /** Value of the characteristic for (triggered, idle). */
  values: [triggered: number, idle: number];
}

const DEFAULT_MODEL: Record<ZoneType, string> = {
  motion: 'Motion detector',
  contact: 'Door/window contact',
  smoke: 'Smoke detector',
  leak: 'Leak detector',
  co: 'Carbon monoxide detector',
  siren: 'Siren',
  remote: 'Keyfob',
};

/** A detector, exposed as the closest HomeKit sensor. */
export class ZoneAccessory {
  private readonly service: Service;
  private readonly binding: Binding;
  private state: ZoneState;
  private resetTimer?: NodeJS.Timeout;
  /** What the Ajax account says about the detector, when the cloud connection is on. */
  private cloud?: CloudDevice;
  /** The firmware last read from the Ajax account, when it is read at all. */
  private firmware?: string;
  /** Motion is momentary: it clears on its own after a delay instead of waiting for a restore event. */
  private motionExpired = false;

  constructor(
    private readonly api: API,
    private readonly accessory: PlatformAccessory<ZoneContext>,
    private readonly device: DeviceConfig,
    model: AjaxModel,
    private readonly motionResetSeconds: number,
    private readonly options: ZoneOptions = {},
  ) {
    const { Service, Characteristic } = api.hap;
    this.firmware = options.firmware ? accessory.context.firmware : undefined;

    accessory.getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Ajax Systems')
      .setCharacteristic(Characteristic.Model, this.modelText())
      .setCharacteristic(Characteristic.SerialNumber, device.serial ?? `Device ${device.zone}`)
      .setCharacteristic(Characteristic.FirmwareRevision, this.firmware ?? device.firmware ?? PLUGIN_VERSION);

    this.binding = this.bindingFor(device.type);
    this.service = accessory.services.find((existing) => existing.UUID === this.binding.service.UUID)
      ?? accessory.addService(new this.binding.service(accessory.displayName));
    this.service.setCharacteristic(Characteristic.Name, accessory.displayName);

    this.state = model.zone(device.zone);

    this.service.getCharacteristic(this.binding.characteristic).onGet(() => this.detection());
    this.service.getCharacteristic(Characteristic.StatusTampered).onGet(() => (this.tampered() ? 1 : 0));
    this.service.getCharacteristic(Characteristic.StatusLowBattery).onGet(() => (this.lowBattery() ? 1 : 0));
    this.service.getCharacteristic(Characteristic.StatusFault).onGet(() => (this.fault() ? 1 : 0));
    this.service.getCharacteristic(Characteristic.StatusActive).onGet(() => this.active());

    this.render();
    model.on('zone', (zone, state) => {
      if (zone === device.zone) {
        this.onChange(state);
      }
    });
    model.on('alarm', (zone, kind) => {
      if (zone === device.zone) {
        this.onAlarm(kind);
      }
    });
  }

  get zone(): number {
    return this.device.zone;
  }

  dispose(): void {
    clearTimeout(this.resetTimer);
  }

  /** The id the Ajax account knows this detector by, once the account was read. */
  get cloudId(): string | undefined {
    return this.cloud?.id.toUpperCase();
  }

  /** The firmware the detector runs, as just read from the Ajax account. Remembered across restarts. */
  setFirmware(version: string): void {
    const { Service, Characteristic } = this.api.hap;
    this.firmware = version;
    const details = this.accessory.getService(Service.AccessoryInformation)!;
    details.updateCharacteristic(Characteristic.FirmwareRevision, version);
    details.updateCharacteristic(Characteristic.Model, this.modelText());
    rememberFirmware(this.api, this.accessory, version);
  }

  /**
   * What HomeKit shows as the model: the one typed in the config, else what the Ajax account calls the detector.
   * HomeKit shows only three numbers of the firmware, so a four-number version is also written after the model.
   */
  private modelText(): string {
    if (this.device.model) {
      return this.device.model;
    }
    const family = this.cloud?.family;
    const base = family ? displayFamily(family) : DEFAULT_MODEL[this.device.type];
    return this.firmware && hasFourNumbers(this.firmware) ? `${base} (${this.firmware})` : base;
  }

  /** Takes in what the Ajax account says about this detector: how it is, its battery, its temperature, what it is. */
  applyCloud(info: CloudDevice): void {
    const { Service, Characteristic } = this.api.hap;
    this.cloud = info;

    const details = this.accessory.getService(Service.AccessoryInformation)!;
    details.updateCharacteristic(Characteristic.Model, this.modelText());
    if (!this.device.serial && info.id) {
      details.setCharacteristic(Characteristic.SerialNumber, info.id);
    }

    const before = this.accessory.services.length;
    this.syncBattery(info);
    this.syncTemperature(info);
    if (this.accessory.services.length !== before) {
      // Homebridge only writes its cache now and then: have it keep the services that came or went.
      this.api.updatePlatformAccessories([this.accessory]);
    }
    this.render();
  }

  private syncBattery(info: CloudDevice): void {
    const { Service, Characteristic } = this.api.hap;
    const existing = this.accessory.getService(Service.Battery);
    if (info.batteryPercent === undefined) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return;
    }
    const battery = existing ?? this.accessory.addService(Service.Battery, `${this.accessory.displayName} battery`);
    battery.updateCharacteristic(Characteristic.BatteryLevel, Math.min(100, info.batteryPercent));
    battery.updateCharacteristic(Characteristic.ChargingState, Characteristic.ChargingState.NOT_CHARGEABLE);
    battery.updateCharacteristic(Characteristic.StatusLowBattery, this.lowBattery() ? 1 : 0);
  }

  private syncTemperature(info: CloudDevice): void {
    const { Service, Characteristic } = this.api.hap;
    const existing = this.accessory.getServiceById(Service.TemperatureSensor, 'temperature');
    if (!this.options.temperature || info.temperature === undefined) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return;
    }
    const name = `${this.accessory.displayName} temperature`;
    const sensor = existing ?? this.accessory.addService(Service.TemperatureSensor, name, 'temperature');
    sensor.updateCharacteristic(Characteristic.CurrentTemperature, info.temperature);
  }

  /** Reported by the detector itself over SIA, or seen as such by the Ajax account. */
  private tampered(): boolean {
    return this.state.tampered || this.cloud?.tampered === true;
  }

  private lowBattery(): boolean {
    return this.state.lowBattery || this.cloud?.batteryLow === true;
  }

  /** The detector is not deactivated (bypassed), as told by the hub or seen by the Ajax account. */
  private active(): boolean {
    return !this.state.deactivated && !this.cloud?.bypassed;
  }

  /** The detector lost contact with the hub (told by the hub itself, or seen by the Ajax account), or reports a malfunction. */
  private fault(): boolean {
    return this.state.offline || this.state.malfunction || (this.cloud !== undefined && (!this.cloud.online || this.cloud.malfunction));
  }

  private bindingFor(type: ZoneType): Binding {
    const { Service: S, Characteristic: C } = this.api.hap;
    switch (type) {
      case 'motion':
        return { service: S.MotionSensor, characteristic: C.MotionDetected, source: 'intrusion', values: [1, 0] };
      case 'contact':
        return {
          service: S.ContactSensor,
          characteristic: C.ContactSensorState,
          source: 'intrusion',
          values: [C.ContactSensorState.CONTACT_NOT_DETECTED, C.ContactSensorState.CONTACT_DETECTED],
        };
      case 'smoke':
        return { service: S.SmokeSensor, characteristic: C.SmokeDetected, source: 'fire', values: [1, 0] };
      case 'leak':
        return { service: S.LeakSensor, characteristic: C.LeakDetected, source: 'water', values: [1, 0] };
      case 'co':
        return { service: S.CarbonMonoxideSensor, characteristic: C.CarbonMonoxideDetected, source: 'gas', values: [1, 0] };
      case 'siren':
      case 'remote':
        // No HomeKit service fits a siren or a keyfob: a contact sensor that always reads closed carries their battery,
        // tamper and "no response" states.
        return {
          service: S.ContactSensor,
          characteristic: C.ContactSensorState,
          values: [C.ContactSensorState.CONTACT_NOT_DETECTED, C.ContactSensorState.CONTACT_DETECTED],
        };
    }
  }

  private onChange(state: ZoneState): void {
    this.state = state;
    if (!this.binding.source || !state[this.binding.source]) {
      clearTimeout(this.resetTimer);
      this.motionExpired = false;
    }
    this.render();
  }

  /** Every alarm event, including repeats the model does not see as a state change. */
  private onAlarm(kind: AlarmKind): void {
    if (this.device.type !== 'motion' || kind !== this.binding.source) {
      return;
    }
    clearTimeout(this.resetTimer);
    this.motionExpired = false;
    this.resetTimer = setTimeout(() => {
      this.motionExpired = true;
      this.render();
    }, this.motionResetSeconds * 1000);
    this.render();
  }

  private detection(): number {
    const [triggered, idle] = this.binding.values;
    const active = this.binding.source !== undefined && this.state[this.binding.source] && !this.motionExpired;
    return active ? triggered : idle;
  }

  private render(): void {
    const { Characteristic } = this.api.hap;
    this.service.updateCharacteristic(this.binding.characteristic, this.detection());
    this.service.updateCharacteristic(Characteristic.StatusTampered, this.tampered() ? 1 : 0);
    this.service.updateCharacteristic(Characteristic.StatusLowBattery, this.lowBattery() ? 1 : 0);
    this.service.updateCharacteristic(Characteristic.StatusFault, this.fault() ? 1 : 0);
    this.service.updateCharacteristic(Characteristic.StatusActive, this.active());
  }
}
