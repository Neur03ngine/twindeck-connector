export const deviceCategories = ['security', 'lighting', 'heating', 'air_conditioning', 'appliance', 'fire', 'multimedia', 'energy', 'others'] as const;

export function isSecurityEntity(domain: string, deviceClass: unknown) {
  return ['lock', 'camera', 'alarm_control_panel', 'siren'].includes(domain) || domain === 'binary_sensor'
    && typeof deviceClass === 'string' && ['door', 'window', 'opening', 'motion', 'occupancy', 'moisture', 'sound'].includes(deviceClass);
}
