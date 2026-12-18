-- Behave like hosted Supabase: the API roles hold grants on everything
GRANT ALL ON ALL TABLES IN SCHEMA public TO authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO authenticated, service_role;

INSERT INTO auth.users (id, email, encrypted_password, raw_app_meta_data) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'owner@example.com', '$2a$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ012', '{"role":"owner"}'),
  ('00000000-0000-0000-0000-0000000000a2', 'legacy@example.com', '$2a$10$legacylegacylegacylegacu1234567890123456789012345678', '{}'),
  ('00000000-0000-0000-0000-0000000000a3', 'envowner@example.com', NULL, '{}'),
  ('00000000-0000-0000-0000-0000000000a4', 'bystander@example.com', '$2a$10$bystanderbystanderbystau1234567890123456789012345', '{}');

INSERT INTO auth.mfa_factors (user_id, status, secret) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'verified', 'JBSWY3DPEHPK3PXP'),
  ('00000000-0000-0000-0000-0000000000a2', 'verified', 'v1:aGVsbG8gd29ybGQ=:c2VjcmV0'),
  ('00000000-0000-0000-0000-0000000000a4', 'unverified', 'JBSWY3DPEHPK3PXP');

INSERT INTO public.folders (id, name, uploaded_by) VALUES
  ('00000000-0000-0000-0000-0000000000f1', 'Invoices', '00000000-0000-0000-0000-0000000000a1');
INSERT INTO public.files (id, filename, original_filename, file_path, file_size, mime_type, uploaded_by) VALUES
  ('00000000-0000-0000-0000-0000000000b1', 'a.pdf', 'a.pdf', 'a1/a.pdf', 1234, 'application/pdf', '00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-0000000000b2', 'b.pdf', 'b.pdf', 'a2/b.pdf', 99, 'application/pdf', '00000000-0000-0000-0000-0000000000a2');
INSERT INTO public.deliveries (id, owner_id, short_code, title) VALUES
  ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000a1', 'abc123', 'March contracts');
INSERT INTO public.delivery_recipients (id, delivery_id, kind, identifier, identifier_type, method) VALUES
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000d1', 'person', 'someone@example.com', 'email', 'email_code');
INSERT INTO public.delivery_files (delivery_id, file_id) VALUES
  ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000b1');
INSERT INTO public.delivery_sessions (recipient_id, token_hash, expires_at) VALUES
  ('00000000-0000-0000-0000-0000000000c1', 'hash1', now() + interval '1 day');
INSERT INTO public.verification_codes (recipient_id, code_hash, expires_at) VALUES
  ('00000000-0000-0000-0000-0000000000c1', 'code1', now() + interval '1 hour');
INSERT INTO public.activity (owner_id, type) VALUES ('00000000-0000-0000-0000-0000000000a1', 'opened');
INSERT INTO public.owner_settings (owner_id) VALUES ('00000000-0000-0000-0000-0000000000a1');

-- A table of the owner's own in the same schema, as on a real hosted project: row-level security on,
-- one policy, no grants. The upgrade must leave it alone.
CREATE TABLE public.keepalive (id integer PRIMARY KEY);
INSERT INTO public.keepalive VALUES (1);
ALTER TABLE public.keepalive ENABLE ROW LEVEL SECURITY;
CREATE POLICY "anon read" ON public.keepalive FOR SELECT TO anon USING (true);
REVOKE ALL ON public.keepalive FROM anon, authenticated, service_role;
