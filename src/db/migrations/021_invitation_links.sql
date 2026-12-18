ALTER TABLE invitations ADD COLUMN invited_by_email text;
ALTER TABLE invitations ADD COLUMN link_expires_timestamp bigint;

CREATE TABLE invitation_links (
  code_hash text PRIMARY KEY,
  invitation_id bigint NOT NULL REFERENCES invitations(id) ON DELETE CASCADE
);

CREATE INDEX invitation_links_invitation_id_idx ON invitation_links (invitation_id);
