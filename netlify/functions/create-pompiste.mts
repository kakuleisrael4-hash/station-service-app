// =====================================================================
//  Netlify Function : create-pompiste  (API Route sécurisée côté serveur)
//  Crée le compte Auth d'un pompiste via auth.admin.createUser (service_role)
//  + sa fiche RH, SANS déconnecter l'admin (jamais de signUp côté client).
//  Se déploie automatiquement avec le site (git push -> Netlify).
//
//  Variable d'environnement à définir dans Netlify (Site settings > Env vars) :
//    SUPABASE_SERVICE_ROLE_KEY = clé service_role (Supabase > Settings > API)
//  (SUPABASE_URL / SUPABASE_ANON_KEY ont des valeurs par défaut publiques.)
// =====================================================================
import { createClient } from '@supabase/supabase-js';

const URL = process.env.SUPABASE_URL || 'https://hdaylxyxvetngelvxzpr.supabase.co';
const ANON = process.env.SUPABASE_ANON_KEY || 'sb_publishable_9jF-u67t9mGDw43DuGWX3Q_g7FuWSkr';
const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

// Appelée uniquement par le site lui-même : aucun en-tête CORS, donc aucun
// autre site ne peut l'utiliser depuis un navigateur.
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export default async (req: Request) => {
  if (req.method !== 'POST') return json({ error: 'Méthode non autorisée.' }, 405);
  if (!SERVICE) return json({ error: 'SUPABASE_SERVICE_ROLE_KEY non configurée sur Netlify.' }, 500);

  try {
    // 1) Vérifier que l'appelant est un admin (via son JWT).
    const caller = createClient(URL, ANON, { global: { headers: { Authorization: req.headers.get('authorization') || '' } } });
    const { data: { user } } = await caller.auth.getUser();
    if (!user) return json({ error: 'Non authentifié.' }, 401);

    const admin = createClient(URL, SERVICE);
    const { data: prof } = await admin.from('users').select('role').eq('id', user.id).single();
    if (prof?.role !== 'admin') return json({ error: "Action réservée à l'administrateur." }, 403);

    // 2) Créer le compte Auth (email confirmé d'office).
    const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const email = text(b?.email, 254).toLowerCase(), display_name = text(b?.display_name, 100), phone = text(b?.phone, 40);
    const password = typeof b?.password === 'string' ? b.password : '';
    const base_salary = Number(b?.base_salary ?? 0), base_salary_usd = Number(b?.base_salary_usd ?? 0);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'E-mail invalide.' }, 400);
    if (!display_name) return json({ error: 'Nom requis.' }, 400);
    if (password.length < 10 || password.length > 72) return json({ error: 'Mot de passe : 10 à 72 caractères.' }, 400);
    if (![base_salary, base_salary_usd].every((x) => Number.isFinite(x) && x >= 0 && x < 1e12)) return json({ error: 'Salaire invalide.' }, 400);

    const { data: created, error: cErr } = await admin.auth.admin.createUser({
      email, password, email_confirm: true, user_metadata: { full_name: display_name },
    });
    if (cErr || !created?.user) return json({ error: cErr?.message ?? 'Création du compte échouée.' }, 400);
    const id = created.user.id;

    // 3) Rôle pompiste + fiche RH liée (rollback du compte si la fiche échoue).
    const { error: uErr } = await admin.from('users').upsert({ id, email, full_name: display_name, role: 'pompiste' }, { onConflict: 'id' });
    if (uErr) { await admin.auth.admin.deleteUser(id); return json({ error: 'Rôle non attribué, compte annulé : ' + uErr.message }, 400); }
    const { error: pErr } = await admin.from('pompiste_profiles').insert({
      user_id: id, display_name, phone: phone || null, base_salary, base_salary_usd,
    });
    if (pErr) { await admin.auth.admin.deleteUser(id); return json({ error: 'Fiche RH non créée : ' + pErr.message }, 400); }

    return json({ ok: true, user_id: id });
  } catch (e) {
    console.error(e);
    return json({ error: 'Erreur interne. Réessayez.' }, 500);
  }
};
