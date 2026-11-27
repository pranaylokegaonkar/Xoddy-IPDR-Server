-- Synthetic-only fixture, matching the live flow table's columns and indexes.
-- No migrations or copies from an application database are used.
CREATE TABLE flow_records (
  id serial PRIMARY KEY, nas_id integer NOT NULL,
  src_ip text NOT NULL, dst_ip text NOT NULL, src_nat_ip text, dst_nat_ip text,
  src_port integer NOT NULL, dst_port integer NOT NULL, protocol integer NOT NULL,
  bytes bigint NOT NULL, packets bigint NOT NULL, flow_version text NOT NULL,
  start_time timestamptz NOT NULL, end_time timestamptz NOT NULL,
  flow_date date NOT NULL, archived integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX flow_records_nas_idx ON flow_records(nas_id);
CREATE INDEX flow_records_date_idx ON flow_records(flow_date);
CREATE INDEX flow_records_src_idx ON flow_records(src_ip);
CREATE INDEX flow_records_dst_idx ON flow_records(dst_ip);
CREATE INDEX flow_records_start_idx ON flow_records(start_time);
CREATE INDEX flow_records_archived_end_idx ON flow_records(archived, end_time);
CREATE TABLE nas_devices (
  id serial PRIMARY KEY, name text NOT NULL, ip_address text NOT NULL,
  location text, description text, flow_version text NOT NULL DEFAULT 'v9',
  enabled boolean NOT NULL DEFAULT true, last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO nas_devices(name, ip_address) VALUES ('Synthetic NAS', '192.0.2.1');
CREATE TABLE notifications (
  id serial PRIMARY KEY, type text NOT NULL, severity text NOT NULL DEFAULT 'info',
  title text NOT NULL, message text NOT NULL, nas_id integer,
  read boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE flow_archives (
  id serial PRIMARY KEY, compressed_bytes bigint NOT NULL
);
CREATE TABLE collector_receipts (
  id text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX collector_receipts_created_idx ON collector_receipts(created_at);
