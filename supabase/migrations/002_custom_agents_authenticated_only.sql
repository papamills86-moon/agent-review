-- Close anonymous access to the shared agent pool.
--
-- 001's policy has no TO clause, so it applies to PUBLIC, which includes the
-- anon role. The anon key ships in the frontend bundle, so anyone could read
-- (including creators' emails in created_by), insert, rewrite or delete agents
-- without signing in. Custom agents' text feeds the review board and the
-- coding-agent prompt, so this is a prompt-injection path.
--
-- This restricts the pool to signed-in users, which is what 001's comment and
-- CLAUDE.md already describe. It does not stop a signed-in user from planting
-- an agent: sign-up is open, so moderation or server-side writes are a separate
-- decision.

drop policy if exists "Authenticated users full access" on public.custom_agents;

revoke all on table public.custom_agents from anon;

create policy "Authenticated users full access"
  on public.custom_agents
  for all
  to authenticated
  using (true)
  with check (true);
