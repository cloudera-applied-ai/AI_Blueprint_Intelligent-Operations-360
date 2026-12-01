'use strict';

/**
 * IoT device inventory — 64 devices across 14 device types and 26 zones.
 *
 * Extracted from the original iot-simulator.js initializeDevices(), which built
 * this inventory in memory on construction and never persisted it. The 1,300
 * lines of prediction heuristics that surrounded it are consumer-side analytics
 * and belong to the Application service; this module is just the inventory.
 *
 * `zone` is the IoT-native label; the canonical park area is derived via
 * src/domain/iot-zones.js and is null for devices outside guest areas.
 */

const { areaForZone } = require('./iot-zones');

const RAW_DEVICES = [
  { deviceId: 'cam-entrance-1', deviceType: 'camera', zone: 'Main Entrance', cameraType: 'thermal-rgb', capabilities: ['crowd_density', 'facial_recognition', 'behavior_analysis', 'weapon_detection'] },
  { deviceId: 'cam-entrance-2', deviceType: 'camera', zone: 'Main Entrance', cameraType: 'thermal-rgb', capabilities: ['crowd_density', 'facial_recognition', 'behavior_analysis', 'weapon_detection'] },
  { deviceId: 'cam-entrance-3', deviceType: 'camera', zone: 'South Entrance', cameraType: 'thermal-rgb', capabilities: ['crowd_density', 'facial_recognition', 'behavior_analysis', 'weapon_detection'] },
  { deviceId: 'cam-entrance-4', deviceType: 'camera', zone: 'South Entrance', cameraType: 'thermal-rgb', capabilities: ['crowd_density', 'facial_recognition', 'behavior_analysis', 'weapon_detection'] },
  { deviceId: 'cam-thunder-1', deviceType: 'camera', zone: 'Thunder Mountain', cameraType: 'high-speed', capabilities: ['safety_monitoring', 'structural_analysis', 'vibration_detection'] },
  { deviceId: 'cam-thunder-2', deviceType: 'camera', zone: 'Thunder Mountain', cameraType: 'thermal-rgb', capabilities: ['crowd_density', 'queue_analysis', 'behavior_analysis'] },
  { deviceId: 'cam-thunder-3', deviceType: 'camera', zone: 'Thunder Mountain', cameraType: 'safety-focused', capabilities: ['safety_monitoring', 'emergency_detection', 'crowd_control'] },
  { deviceId: 'cam-rocket-1', deviceType: 'camera', zone: 'Space Rocket', cameraType: 'high-speed', capabilities: ['safety_monitoring', 'structural_analysis', 'vibration_detection'] },
  { deviceId: 'cam-rocket-2', deviceType: 'camera', zone: 'Space Rocket', cameraType: 'thermal-rgb', capabilities: ['crowd_density', 'queue_analysis', 'behavior_analysis'] },
  { deviceId: 'cam-fantasy-1', deviceType: 'camera', zone: 'Fantasy Kingdom', cameraType: 'standard', capabilities: ['crowd_density', 'behavior_analysis', 'child_monitoring'] },
  { deviceId: 'cam-fantasy-2', deviceType: 'camera', zone: 'Fantasy Kingdom', cameraType: 'safety-focused', capabilities: ['child_separation', 'fall_detection', 'crowd_control'] },
  { deviceId: 'cam-fantasy-3', deviceType: 'camera', zone: 'Fantasy Kingdom', cameraType: 'retail-analytics', capabilities: ['dwell_time', 'product_interaction', 'queue_analysis'] },
  { deviceId: 'cam-adventure-1', deviceType: 'camera', zone: 'Adventure Land', cameraType: 'standard', capabilities: ['crowd_density', 'behavior_analysis', 'safety_monitoring'] },
  { deviceId: 'cam-adventure-2', deviceType: 'camera', zone: 'Adventure Land', cameraType: 'safety-focused', capabilities: ['emergency_detection', 'aggressive_behavior', 'crowd_control'] },
  { deviceId: 'cam-food-north-1', deviceType: 'camera', zone: 'Food Court North', cameraType: 'standard', capabilities: ['queue_analysis', 'cleanliness_monitoring', 'slip_fall_detection'] },
  { deviceId: 'cam-food-north-2', deviceType: 'camera', zone: 'Food Court North', cameraType: 'thermal-rgb', capabilities: ['crowd_density', 'behavior_analysis', 'heat_mapping'] },
  { deviceId: 'cam-food-south-1', deviceType: 'camera', zone: 'Food Court South', cameraType: 'standard', capabilities: ['queue_analysis', 'cleanliness_monitoring', 'slip_fall_detection'] },
  { deviceId: 'cam-food-south-2', deviceType: 'camera', zone: 'Food Court South', cameraType: 'retail-analytics', capabilities: ['dwell_time', 'product_interaction', 'theft_detection'] },
  { deviceId: 'cam-retail-plaza-1', deviceType: 'camera', zone: 'Gift Shop Plaza', cameraType: 'retail-analytics', capabilities: ['dwell_time', 'product_interaction', 'theft_detection', 'heat_mapping'] },
  { deviceId: 'cam-retail-plaza-2', deviceType: 'camera', zone: 'Gift Shop Plaza', cameraType: 'standard', capabilities: ['crowd_density', 'queue_analysis', 'behavior_analysis'] },
  { deviceId: 'cam-kids-1', deviceType: 'camera', zone: 'Kids Zone', cameraType: 'safety-focused', capabilities: ['child_separation', 'aggressive_behavior', 'fall_detection', 'lost_child'] },
  { deviceId: 'cam-kids-2', deviceType: 'camera', zone: 'Kids Zone', cameraType: 'standard', capabilities: ['crowd_density', 'behavior_analysis', 'parent_child_tracking'] },
  { deviceId: 'cam-parking-a1', deviceType: 'camera', zone: 'Parking Lot A', cameraType: 'wide-area', capabilities: ['vehicle_counting', 'license_plate', 'suspicious_activity', 'traffic_flow'] },
  { deviceId: 'cam-parking-a2', deviceType: 'camera', zone: 'Parking Lot A', cameraType: 'wide-area', capabilities: ['vehicle_counting', 'license_plate', 'suspicious_activity', 'traffic_flow'] },
  { deviceId: 'cam-parking-a3', deviceType: 'camera', zone: 'Parking Lot A', cameraType: 'security-focused', capabilities: ['suspicious_activity', 'theft_detection', 'emergency_detection'] },
  { deviceId: 'cam-parking-b1', deviceType: 'camera', zone: 'Parking Lot B', cameraType: 'wide-area', capabilities: ['vehicle_counting', 'license_plate', 'suspicious_activity', 'traffic_flow'] },
  { deviceId: 'cam-parking-b2', deviceType: 'camera', zone: 'Parking Lot B', cameraType: 'wide-area', capabilities: ['vehicle_counting', 'license_plate', 'suspicious_activity', 'traffic_flow'] },
  { deviceId: 'cam-parking-b3', deviceType: 'camera', zone: 'Parking Lot B', cameraType: 'security-focused', capabilities: ['suspicious_activity', 'theft_detection', 'emergency_detection'] },
  { deviceId: 'cam-parking-c1', deviceType: 'camera', zone: 'Parking Lot C', cameraType: 'wide-area', capabilities: ['vehicle_counting', 'license_plate', 'suspicious_activity', 'traffic_flow'] },
  { deviceId: 'cam-parking-c2', deviceType: 'camera', zone: 'Parking Lot C', cameraType: 'security-focused', capabilities: ['suspicious_activity', 'theft_detection', 'emergency_detection'] },
  { deviceId: 'iot-weather-central', deviceType: 'weather_station', zone: 'Central Plaza' },
  { deviceId: 'iot-weather-north', deviceType: 'weather_station', zone: 'North Plaza' },
  { deviceId: 'iot-weather-south', deviceType: 'weather_station', zone: 'South Gate' },
  { deviceId: 'iot-thunder-motor-1', deviceType: 'ride_sensor', zone: 'Thunder Mountain' },
  { deviceId: 'iot-thunder-track-1', deviceType: 'structural_sensor', zone: 'Thunder Mountain' },
  { deviceId: 'iot-thunder-safety-1', deviceType: 'safety_sensor', zone: 'Thunder Mountain' },
  { deviceId: 'iot-rocket-motor-1', deviceType: 'ride_sensor', zone: 'Space Rocket' },
  { deviceId: 'iot-rocket-hydraulic-1', deviceType: 'hydraulic_sensor', zone: 'Space Rocket' },
  { deviceId: 'iot-fantasy-carousel-1', deviceType: 'ride_sensor', zone: 'Fantasy Kingdom' },
  { deviceId: 'iot-fantasy-teacups-1', deviceType: 'ride_sensor', zone: 'Fantasy Kingdom' },
  { deviceId: 'iot-adventure-water-1', deviceType: 'ride_sensor', zone: 'Adventure Land' },
  { deviceId: 'iot-adventure-zipline-1', deviceType: 'safety_sensor', zone: 'Adventure Land' },
  { deviceId: 'iot-water-splash-1', deviceType: 'water_quality', zone: 'Splash Zone' },
  { deviceId: 'iot-water-adventure-1', deviceType: 'water_quality', zone: 'Adventure Land' },
  { deviceId: 'iot-trash-food-north', deviceType: 'smart_trash', zone: 'Food Court North' },
  { deviceId: 'iot-trash-food-south', deviceType: 'smart_trash', zone: 'Food Court South' },
  { deviceId: 'iot-trash-main-street', deviceType: 'smart_trash', zone: 'Main Street' },
  { deviceId: 'iot-trash-parking-a', deviceType: 'smart_trash', zone: 'Parking Lot A' },
  { deviceId: 'iot-trash-parking-b', deviceType: 'smart_trash', zone: 'Parking Lot B' },
  { deviceId: 'iot-energy-main-1', deviceType: 'energy_monitor', zone: 'Main Power Station' },
  { deviceId: 'iot-energy-thunder-1', deviceType: 'energy_monitor', zone: 'Thunder Mountain' },
  { deviceId: 'iot-energy-food-1', deviceType: 'energy_monitor', zone: 'Food Court North' },
  { deviceId: 'iot-sound-concert-1', deviceType: 'acoustic_sensor', zone: 'Concert Area' },
  { deviceId: 'iot-sound-thunder-1', deviceType: 'acoustic_sensor', zone: 'Thunder Mountain' },
  { deviceId: 'iot-air-theater-1', deviceType: 'air_quality', zone: 'Indoor Theater' },
  { deviceId: 'iot-air-food-north', deviceType: 'air_quality', zone: 'Food Court North' },
  { deviceId: 'iot-air-retail-1', deviceType: 'air_quality', zone: 'Gift Shop Plaza' },
  { deviceId: 'iot-restroom-main-1', deviceType: 'smart_restroom', zone: 'Main Restroom Block' },
  { deviceId: 'iot-restroom-food-1', deviceType: 'smart_restroom', zone: 'Food Court Restroom' },
  { deviceId: 'iot-restroom-parking-1', deviceType: 'smart_restroom', zone: 'Parking Restroom' },
  { deviceId: 'iot-security-perimeter-1', deviceType: 'perimeter_sensor', zone: 'Perimeter North' },
  { deviceId: 'iot-security-perimeter-2', deviceType: 'perimeter_sensor', zone: 'Perimeter South' },
  { deviceId: 'iot-lighting-main-1', deviceType: 'smart_lighting', zone: 'Main Street' },
  { deviceId: 'iot-lighting-parking-1', deviceType: 'smart_lighting', zone: 'Parking Lot A' },
];

/** Metrics each device type emits, with plausible ranges and units. */
const DEVICE_METRICS = {
  camera:            [{ metric: 'people_count', unit: 'count', min: 0,    max: 400 },
                      { metric: 'dwell_seconds', unit: 's',    min: 20,   max: 1800 }],
  weather_station:   [{ metric: 'temperature',  unit: 'F',     min: 20,   max: 105 },
                      { metric: 'humidity',     unit: '%',     min: 15,   max: 100 },
                      { metric: 'wind_speed',   unit: 'mph',   min: 0,    max: 35 }],
  ride_sensor:       [{ metric: 'vibration',    unit: 'g',     min: 0.05, max: 1.2 },
                      { metric: 'cycle_count',  unit: 'count', min: 0,    max: 60 }],
  structural_sensor: [{ metric: 'strain',       unit: 'ue',    min: 10,   max: 320 }],
  safety_sensor:     [{ metric: 'brake_pressure', unit: 'psi', min: 80,   max: 160 }],
  hydraulic_sensor:  [{ metric: 'fluid_pressure', unit: 'psi', min: 900,  max: 2200 }],
  water_quality:     [{ metric: 'chlorine',     unit: 'ppm',   min: 0.5,  max: 4 },
                      { metric: 'ph',           unit: 'pH',    min: 6.8,  max: 8.2 }],
  smart_trash:       [{ metric: 'fill_level',   unit: '%',     min: 0,    max: 100 }],
  energy_monitor:    [{ metric: 'power_draw',   unit: 'kW',    min: 40,   max: 900 }],
  acoustic_sensor:   [{ metric: 'sound_level',  unit: 'dB',    min: 45,   max: 105 }],
  air_quality:       [{ metric: 'pm25',         unit: 'ug/m3', min: 2,    max: 80 },
                      { metric: 'co2',          unit: 'ppm',   min: 400,  max: 1400 }],
  smart_restroom:    [{ metric: 'supply_level', unit: '%',     min: 0,    max: 100 },
                      { metric: 'usage_count',  unit: 'count', min: 0,    max: 120 }],
  perimeter_sensor:  [{ metric: 'breach_score', unit: 'score', min: 0,    max: 10 }],
  smart_lighting:    [{ metric: 'lumens',       unit: 'lm',    min: 0,    max: 12000 }],
};

/** Devices with their canonical area resolved. */
const DEVICES = RAW_DEVICES.map((d) => ({
  ...d,
  area: areaForZone(d.zone),
  location: d.zone,
  status: 'online',
  metadata: {
    ...(d.cameraType ? { cameraType: d.cameraType } : {}),
    ...(d.capabilities ? { capabilities: d.capabilities } : {}),
  },
}));

const DEVICE_TYPES = [...new Set(DEVICES.map((d) => d.deviceType))].sort();

// Every device type must declare metrics, or its readings would be empty.
(function validate() {
  const missing = DEVICE_TYPES.filter((t) => !DEVICE_METRICS[t]);
  if (missing.length) {
    throw new Error(`Device types without declared metrics: ${missing.join(', ')}`);
  }
})();

module.exports = { DEVICES, DEVICE_TYPES, DEVICE_METRICS };
