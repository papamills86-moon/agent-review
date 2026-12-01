-- Grant table privileges explicitly.
--
-- Projects created since 2026-05-30 no longer grant privileges on new public
-- tables to the API roles automatically. Without these grants every Data API
-- call on custom_agents returns 42501 (permission denied), and the app quietly
-- shows no custom agents. On older projects the grants already exist, so this
-- is a no-op there. anon stays revoked (see 002).

grant select, insert, update, delete on table public.custom_agents to authenticated;
grant select, insert, update, delete on table public.custom_agents to service_role;
