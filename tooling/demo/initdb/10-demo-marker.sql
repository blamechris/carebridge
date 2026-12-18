-- Disposable-database marker. Only the demo compose file mounts this script,
-- so only a database created by it carries this comment. The launcher and the
-- demo seed refuse to run unless they read this exact text back.
COMMENT ON DATABASE carebridge_demo IS 'carebridge synthetic demo - disposable';
