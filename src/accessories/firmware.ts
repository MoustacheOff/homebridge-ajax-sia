import type { API, PlatformAccessory } from 'homebridge';

/** What an accessory keeps between runs about its firmware. */
export type FirmwareContext = { firmware?: string };

/** Remembers the firmware last read from the Ajax account, so that a restart shows it before it is read again. */
export function rememberFirmware(api: API, accessory: PlatformAccessory<FirmwareContext>, version: string): void {
  if (accessory.context.firmware !== version) {
    accessory.context.firmware = version;
    api.updatePlatformAccessories([accessory]);
  }
}

/** HomeKit shows three numbers of a firmware version; Ajax's detectors have four. */
export const hasFourNumbers = (version: string): boolean => version.split('.').length > 3;
