import { createHash, randomUUID } from 'node:crypto';
import { afterAll, expect, it, vi } from 'vitest';

const url = new URL(process.env.DATABASE_URL!);
if (url.pathname !== '/konektag_test' || !['localhost','127.0.0.1'].includes(url.hostname)) throw new Error('Disposable localhost database required');
process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
const remote = { email:'before@example.invalid', firstName:'Before', lastName:'Test', emailVerified:true };
const save = vi.fn(async (_id:string, patch:object) => { Object.assign(remote,patch); });
vi.mock('../../src/infrastructure/adapters/keycloak-adapter.ts', () => ({keycloakAdapter:{
  getUser:async()=>({...remote}), updateUserIdentity:save, directGrant:vi.fn(async()=>({})),
}}));
const subject=randomUUID();
const target=randomUUID()+'@example.invalid';
let valid=false;
vi.mock('../../src/infrastructure/adapters/redis-adapter.ts',()=>({redisAdapter:{
  issueProfileCode: async()=>{valid=true;return '111111';},
  consumeProfileCode: async(id:string,address:string,code:string)=>{
    if(!valid || id!==subject || address!==target || code!=='111111')return false;
    valid=false;return true;
  },
}}));
const send=vi.fn(async()=>true);
vi.mock('../../src/application/services/resend-service.ts',()=>({emailService:{sendTemplate:send}}));
const {default:db}=await import('../../src/infrastructure/database/pool.ts');
const {encryptionService}=await import('../../src/infrastructure/adapters/encryption-service.ts');
const {GET,PUT}=await import('../../src/api/routes/auth/me.ts');
const {legalDocumentService}=await import('../../src/application/services/legal-document-service.ts');
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const ctx=(body?:object)=>({locals:{user:{keycloak_id:subject}},request:new Request('https://api.invalid/api/auth/me',{
  method:body?'PUT':'GET',body:body?JSON.stringify(body):undefined,
})} as any);
const put=(body:object)=>PUT(ctx(body));
const get=async()=>await (await GET(ctx())).json();
afterAll(()=>db.end());

it('corrects the session registration, protects consent and proof, and rolls back provider failures',async()=>{
  const id=randomUUID();
  await db.query(`INSERT INTO konektag.users(id,keycloak_id,username,email_hash,encrypted_data,state,phone_verified,payment_otp_email,k_send_history_email)
    VALUES($1,$2,$3,$4,$5,'OTP_VERIFIED',true,$6,$7)`,[id,subject,id,digest(remote.email),
    encryptionService.encrypt(JSON.stringify({...remote,phone:'+2421234567'})),remote.email,'custom@example.invalid']);
  expect(await get()).toMatchObject({phoneNumber:'+2421234567',identityEditable:true});
  expect((await put({firstName:'After',lastName:'Updated',phoneNumber:'+2427654321',locale:'en',
    city:'London',birthDate:'1999-02-01',displayName:'Test',address:null,country:'GB'})).status).toBe(200);
  expect(await get()).toMatchObject({firstName:'After',lastName:'Updated',phoneNumber:'+2427654321',phoneVerified:false,
    city:'London',birthDate:'1999-02-01',locale:'en',country:'GB'});
  expect((await put({requestEmailCode:target})).status).toBe(202);
  expect(send).toHaveBeenCalledWith('otpCode','en',target,expect.objectContaining({code:'111111'}));
  const change={email:target,emailCode:'111111',currentPassword:'synthetic'};
  expect((await put({...change,email:'other@example.invalid'})).status).toBe(422);
  expect((await put({...change,emailCode:'123456'})).status).toBe(422);
  expect((await get()).email).toBe('before@example.invalid');
  expect((await put(change)).status).toBe(200);
  expect(await get()).toMatchObject({email:target,emailVerified:true,paymentOtpEmail:target,kSendHistoryEmail:'custom@example.invalid'});
  const {rows:[row]}=await db.query('SELECT encrypted_data,phone_hash,email_hash FROM konektag.users WHERE id=$1',[id]);
  expect(row.email_hash).toBe(digest(target));expect(row.phone_hash).toBe(digest('+2427654321'));
  expect(JSON.parse(encryptionService.decrypt(row.encrypted_data))).toMatchObject({email:target,firstName:'After',phone:'+2427654321'});
  const docs=['terms','privacy'].map(type=>({type,id:type,country:'GB',version:'1',hash:digest(type),url:'https://example.invalid/'+type,content:'canonical'}));
  vi.spyOn(legalDocumentService,'active').mockResolvedValue(docs as any);
  expect((await put({legalCountry:'GB',acceptedTerms:true,legalDocuments:docs.map(d=>({...d,hash:digest('obsolete')}))})).status).toBe(409);
  expect((await put({legalCountry:'GB',acceptedTerms:true,legalDocuments:docs.map(d=>({...d,content:'untrusted'}))})).status).toBe(200);
  expect((await get()).legalCountry).toBe('GB');
  expect((await db.query('SELECT terms_content_snapshot FROM konektag.legal_consents WHERE user_id=$1',[id])).rows).toEqual([{terms_content_snapshot:'canonical'}]);
  save.mockRejectedValueOnce(new Error('IDENTITY_CONFLICT'));
  expect((await put({lastName:'Lost',phoneNumber:null})).status).toBe(409);
  expect(await get()).toMatchObject({lastName:'Updated',phoneNumber:'+2427654321'});
  await db.query(`INSERT INTO konektag.kyc_orders(user_id,status,correlation_id) VALUES ($1,'pending_review',$2)`,[id,randomUUID()]);
  expect((await get()).identityEditable).toBe(true);
  expect((await put({firstName:'Review correction'})).status).toBe(200);
  expect((await get()).firstName).toBe('Review correction');
  expect((await db.query("SELECT status FROM konektag.kyc_orders WHERE user_id=$1",[id])).rows).toEqual([{status:'pending_review'}]);
  await db.query("UPDATE konektag.kyc_orders SET status='rejected' WHERE user_id=$1",[id]);
  expect((await put({firstName:'Corrected'})).status).toBe(200);
  await db.query("UPDATE konektag.kyc_orders SET status='verified',verified_at=now() WHERE user_id=$1",[id]);
  await db.query("UPDATE konektag.users SET state='COMPLETED' WHERE id=$1",[id]);
  expect((await get()).identityLockDetail).toBe(null);
  expect((await put({birthDate:'2000-01-01'})).status).toBe(200);
  expect((await get()).birthDate).toBe('2000-01-01');
  expect((await db.query("SELECT status,verified_at IS NOT NULL AS verified FROM konektag.kyc_orders WHERE user_id=$1",[id])).rows)
    .toEqual([{status:'verified',verified:true}]);
  const audits=(await db.query("SELECT payload FROM konektag.audit_logs WHERE user_id=$1 AND event_type='KYC_IDENTITY_CORRECTED' ORDER BY created_at",[id])).rows;
  expect(audits.at(-1)?.payload).toMatchObject({changedFields:['birthDate'],userState:'COMPLETED',kycHistory:[{status:'verified'}]});
  expect((await put({city:'Paris'})).status).toBe(200);
});
