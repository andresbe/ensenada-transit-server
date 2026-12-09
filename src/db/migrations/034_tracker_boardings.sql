SET LOCAL lock_timeout = '5s';

ALTER TABLE passenger_boardings
  ADD COLUMN tracker_assignment_id UUID REFERENCES vehicle_device_assignments(id) ON DELETE RESTRICT,
  ADD COLUMN tracker_device_revision INTEGER CHECK (tracker_device_revision > 0),
  DROP CONSTRAINT boarding_real_vehicle_required;

-- Preserve legacy Android and simulated test sessions. A hardware session is
-- bound to the exact installation and revision, never to a fabricated driver.
ALTER TABLE passenger_boardings ADD CONSTRAINT boarding_real_vehicle_required CHECK (
  (is_test AND test_bus_id IS NOT NULL
    AND tracker_assignment_id IS NULL AND tracker_device_revision IS NULL)
  OR (NOT is_test AND vehicle_id IS NOT NULL AND test_bus_id IS NULL AND (
    (driver_session_id IS NOT NULL AND tracker_assignment_id IS NULL AND tracker_device_revision IS NULL)
    OR (driver_session_id IS NULL AND tracker_assignment_id IS NOT NULL AND tracker_device_revision IS NOT NULL)
  ))
) NOT VALID;
ALTER TABLE passenger_boardings VALIDATE CONSTRAINT boarding_real_vehicle_required;
