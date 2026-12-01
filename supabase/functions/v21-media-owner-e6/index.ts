import {createHandler} from "./handler.mjs";
Deno.serve(createHandler({base:Deno.env.get("SUPABASE_URL"),service:Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"),origin:"https://1sl2tp.github.io"}));
