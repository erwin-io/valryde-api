-- Some verified trackers expose a device serial/Traccar unique ID but no IMEI.
-- Preserve existing supplied IMEIs, format CHECK and UNIQUE constraints.
ALTER TABLE gps_devices ALTER COLUMN imei DROP NOT NULL;
