-- Once dispatch has begun, expiration no longer interrupts the execution or its recovery.
ALTER TABLE queued_tasks ADD COLUMN IF NOT EXISTS dispatch_started_at timestamptz;
