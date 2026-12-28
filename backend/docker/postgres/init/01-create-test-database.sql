-- Executed by the postgres image on first initialisation only (empty data volume).
-- The e2e/integration suites use this database so they never touch development data.
CREATE DATABASE chat_test;
