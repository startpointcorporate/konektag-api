CREATE TABLE IF NOT EXISTS konektag.editorial_engagement (
  scope text NOT NULL CHECK (scope IN ('dev','design','production','local')),
  resource varchar(128) NOT NULL,
  locale text NOT NULL CHECK (locale IN ('fr','en')),
  counts jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (scope, resource, locale)
);
