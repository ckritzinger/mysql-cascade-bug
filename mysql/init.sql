-- Replication user for PowerSync
CREATE USER 'repl_user'@'%' IDENTIFIED BY 'repl_pass';
GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO 'repl_user'@'%';
GRANT SELECT ON app.* TO 'repl_user'@'%';
FLUSH PRIVILEGES;

USE app;

-- Sentinel table: runner inserts a row, waits until the client sees it => service caught up.
CREATE TABLE marker (
  id VARCHAR(64) PRIMARY KEY
);

-- S1: ON DELETE CASCADE, global stream
CREATE TABLE s1_lists (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(255)
);
CREATE TABLE s1_todos (
  id VARCHAR(64) PRIMARY KEY,
  list_id VARCHAR(64) NOT NULL,
  description VARCHAR(255),
  FOREIGN KEY (list_id) REFERENCES s1_lists(id) ON DELETE CASCADE
);

-- S2: ON DELETE CASCADE, stream parameterized by parent (subquery on owner)
CREATE TABLE s2_lists (
  id VARCHAR(64) PRIMARY KEY,
  owner_id VARCHAR(64) NOT NULL,
  name VARCHAR(255)
);
CREATE TABLE s2_todos (
  id VARCHAR(64) PRIMARY KEY,
  list_id VARCHAR(64) NOT NULL,
  description VARCHAR(255),
  FOREIGN KEY (list_id) REFERENCES s2_lists(id) ON DELETE CASCADE
);

-- S3: ON DELETE SET NULL, global stream
CREATE TABLE s3_lists (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(255)
);
CREATE TABLE s3_todos (
  id VARCHAR(64) PRIMARY KEY,
  list_id VARCHAR(64) NULL,
  description VARCHAR(255),
  FOREIGN KEY (list_id) REFERENCES s3_lists(id) ON DELETE SET NULL
);

-- S4: ON UPDATE CASCADE on a non-PK unique key, global stream
CREATE TABLE s4_lists (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(255)
);
CREATE TABLE s4_todos (
  id VARCHAR(64) PRIMARY KEY,
  list_code VARCHAR(64) NOT NULL,
  description VARCHAR(255),
  FOREIGN KEY (list_code) REFERENCES s4_lists(code) ON UPDATE CASCADE
);
