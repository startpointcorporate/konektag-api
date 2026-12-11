import type { RouteHandler } from '../../http';
import pool from '../../../infrastructure/database/pool.ts';
import { isKonektagCountry, konektagCountries, konektagFrappeSite, KonektagSiteError, resolveKonektagSite } from '../../../application/shared/konektag-site.ts';
import { walletDisplayCurrencyForCountry } from '../../../application/services/operation-currency-service.ts';

const activeEntities = `status='APPROVED' AND deleted_at IS NULL
     AND (valid_from IS NULL OR valid_from<=CURRENT_DATE)
     AND (valid_until IS NULL OR valid_until>=CURRENT_DATE)`;

const json=(body:unknown,status=200)=>Response.json(body,{status});

async function dbUser(locals:any){
 const auth=locals.user; if(!auth?.keycloak_id) return null;
 const {rows:[u]}=await pool.query(
  `SELECT id,country,country_confirmed_at
   FROM konektag.users WHERE keycloak_id=$1 AND deleted_at IS NULL`,[auth.keycloak_id]);
 return u||null;
}

// A first residence selection enables account routing. Financial eligibility
// is still checked separately against the approved entities for each operation.
async function hasResidenceSite(country: string): Promise<boolean> {
 if (!isKonektagCountry(country)) return false;
 try {
  konektagFrappeSite(await resolveKonektagSite(country, { database: pool }));
  return true;
 } catch (error) {
  if (error instanceof KonektagSiteError) return false;
  throw error;
 }
}

export const GET:RouteHandler=async({locals})=>{
 const u=await dbUser(locals); if(!u) return json({error:'UNAUTHORIZED'},401);
 const confirmed=u.country_confirmed_at?new Date(u.country_confirmed_at):null;
 const due=!u.country||!confirmed||confirmed.getTime()<=Date.now()-30*24*60*60*1000;
 const confirmation = {country:u.country||null,countryConfirmedAt:confirmed?.toISOString()||null,due};
 if (u.country?.trim()) return json(confirmation);
 const routes = await Promise.all(konektagCountries.map(hasResidenceSite));
 return json({...confirmation, supportedCountries: konektagCountries.filter((_, index) => routes[index])});
};

export const POST:RouteHandler=async({locals,request})=>{
 const u=await dbUser(locals); if(!u) return json({error:'UNAUTHORIZED'},401);
 const body=await request.json().catch(()=>({}));
 const country=String(body?.country||'').trim().toUpperCase();
 if(!/^[A-Z]{2}$/.test(country)) return json({error:'INVALID_COUNTRY'},400);
 const firstSelection = body?.onlyIfMissing === true;
 const unsupported = () => json({error:'COUNTRY_NOT_SUPPORTED'},409);
 let currency: string;
 if (firstSelection) {
  if (!await hasResidenceSite(country)) return unsupported();
  currency = walletDisplayCurrencyForCountry(country);
 } else {
  const {rows:[supported]}=await pool.query(
   `SELECT country_code,base_currency FROM konektag.legal_entities
    WHERE country_code=$1 AND ${activeEntities}
    ORDER BY valid_from DESC NULLS LAST LIMIT 1`,[country]);
  if(!supported) return unsupported();
  currency = supported.base_currency;
 }
 const missingCountry = firstSelection ? "AND NULLIF(btrim(country), '') IS NULL" : '';
 const {rows:[saved]}=await pool.query(
  `UPDATE konektag.users SET country=$1,country_confirmed_at=now(),updated_at=now()
   WHERE id=$2 AND deleted_at IS NULL ${missingCountry}
   RETURNING country,country_confirmed_at`,[country,u.id]);
 if (!saved) return json({error: missingCountry ? 'COUNTRY_ALREADY_SET' : 'UNAUTHORIZED'}, missingCountry ? 409 : 401);
 return json({country:saved.country,countryConfirmedAt:saved.country_confirmed_at,currency,due:false});
};
