import { createClient } from '@supabase/supabase-js'

// New projects only have publishable keys (sb_publishable_...). The legacy anon
// key is still read for older setups; `||` so an empty variable also falls back.
export const SUPABASE_PUBLIC_KEY: string =
  import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || import.meta.env.VITE_SUPABASE_ANON_KEY

export const supabase = createClient(
  import.meta.env.VITE_SUPABASE_URL,
  SUPABASE_PUBLIC_KEY
)
