// Explicit contract of the SaaS free trial, Mon abonnement and Mon environnement (KON-147).
export function documentSaasTrial(paths) {
 const string = {type:'string'};
 const nullable = schema=>({anyOf:[schema,{type:'null'}]});
 const date = {type:'string',format:'date'};
 const decimal = {type:'string',pattern:'^[0-9]+(?:\\.[0-9]+)?$'};
 const object = (properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
 const array = items=>({type:'array',items});
 const country = {type:'string',enum:['FR','CG','LB']};
 const price = object({amount:decimal,currency:{...string,pattern:'^[A-Z]{3}$'},interval:{type:'string',const:'month'},taxIncluded:{type:'boolean',const:false,description:'Subscription Plan cost (HT). The TTC is computed by ERPNext when the payment link is created.'}});
 const subscription = object({
  subscription:nullable(string),
  offer:nullable(object({id:string,label:string,price:nullable(price)})),
  state:{type:'string',enum:['trial','trial_expired','active','payment_processing','expired','suspended']},
  mode:nullable({type:'string',enum:['Trial','Prepaid','Project Included']}),
  trial:nullable(object({start:nullable(date),end:nullable(date)})),
  end:nullable(date),
  daysRemaining:nullable({type:'integer',minimum:0,description:'Days left including today (network timezone); null when no deadline is known.'}),
  nextPeriod:nullable(object({start:nullable(date),end:nullable(date)})),
  actions:array(object({action:{type:'string',enum:['subscribe','reactivate','renew']},subscription:string}))});
 subscription.description = 'Mon abonnement. trial: show trial.end, wait for expiry. trial_expired: "subscribe" when ready. active: end and "renew". expired: "reactivate". payment_processing: a payment is being applied (or a paid period starts after the trial, see nextPeriod). suspended: no action. No deadline is invented: end is null when Frappe has none.';
 const environment = object({
  site:string,
  state:{type:'string',enum:['unavailable','preparing','ready','attention','expired','suspended']},
  url:nullable({...string,format:'uri',description:'Canonical HTTPS URL, only when ready.'}),
  login:nullable({...string,description:'Konektag account email, shown as the Frappe login; only when ready.'}),
  connect:nullable(object({url:{...string,format:'uri'},target:{type:'string',const:'_blank'}}))});
 environment.description = 'Mon environnement. preparing: provisioning in progress, no access. ready: url/login/connect present. attention: provisioning on hold (failure or missing data); repeating POST /api/account/subscription-trial is safe and never creates a second site. expired/suspended: no access action. Sites are always under konektag.eu.';
 const response = (description,schema)=>({description,headers:{'Cache-Control':{schema:{type:'string',const:'no-store'}}},content:{'application/json':{schema}}});
 const error = (codes,extra={})=>({type:'object',required:['error'],additionalProperties:false,properties:{error:{type:'string',enum:codes},...extra}});
 const routing = ['COUNTRY_RULE_NOT_FOUND','RESIDENCE_COUNTRY_INVALID'];
 const unavailable = ['COUNTRY_RULE_AMBIGUOUS','COUNTRY_RULE_OUTSIDE_KONEKTAG','KONEKTAG_SITE_NOT_CONFIGURED','SUBSCRIPTION_NETWORK_BILLING_UNAVAILABLE','SAAS_ACCOUNT_STATUS_UNAVAILABLE'];
 const scope = {'x-response-schema-scope':'Explicit SaaS trial contract (KON-147).'};

 paths['/api/public/saas/catalog'].get = {...scope,tags:['public'],security:[],operationId:'getPublicSaasCatalog',summary:'Public SaaS offers of a country with price and trial rule',
  description:'Anonymous, read-only. Monthly fixed-rate Subscription Plans of the network company. trial is a preview of the installed rule (J to J+9 inclusive). The Subscription supplies the actual dates.',
  parameters:[{name:'country',in:'query',required:true,schema:{type:'string',pattern:'^[A-Za-z]{2}$'}}],
  responses:{
   '200':response('Offers.',object({country,currency:nullable(string),plans:array(object({id:{...string,description:'Subscription Plan name; send it as planName.'},label:string,activity:nullable(string),price,
    trial:object({days:{type:'integer',minimum:1},start:date,end:date})}))})),
   '400':response('Missing or malformed country.',error(['SAAS_CATALOG_INVALID'])),
   '422':response('Country without a network mapping.',error([...routing,'SAAS_COUNTRY_UNSUPPORTED'])),
   '503':response('Network unavailable.',error([...unavailable,'SAAS_CATALOG_UNAVAILABLE']))},
  'x-source':'src/api/routes/public/saas/catalog.ts'};

 const trialResult = object({created:{type:'boolean'},subscription,environment:nullable(environment)});
 paths['/api/account/subscription-trial'].post = {...scope,tags:['account'],operationId:'postAccountSubscriptionTrial',summary:'Start the free trial of the first SaaS contract',
  description:'No payment, no card, no Link Pay link. Uses the account residence country (its network). Links the account to its Customer server-side, waits for operator assignment of the site, then creates the Trial Subscription (dates set by Frappe) and the provisioning request. Idempotent per account and network: a repeat, a double click or a resumed journey returns 200 with the same contract, never a second trial or site.',
  requestBody:{required:true,content:{'application/json':{schema:object({purchaseId:{...string,format:'uuid'},planName:string,locale:{type:'string',enum:['fr','en']},
   companyDetails:object({name:string,industry:string,email:{...string,format:'email'},address:object({line1:string,city:string,country:string}),siteAlias:{...string,pattern:'^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'}},['name','industry','email','address','siteAlias'])},['purchaseId','planName','locale'])}}},
  responses:{
   '200':response('Trial already started (same contract).',trialResult),
   '201':response('Trial started.',trialResult),
   '202':response('Awaiting site assignment. Repeat without companyDetails to resume.',object({created:{const:false},pendingTrial:string,subscription:{type:'null'},environment:{type:'null'}})),
   '400':response('Invalid body.',error(['SUBSCRIPTION_TRIAL_INVALID'])),
   '401':response('Not signed in.',error(['UNAUTHORIZED'])),
   '409':response('Domain unavailable, contract already exists or trial refused.',error(['SAAS_DOMAIN_UNAVAILABLE','SAAS_TRIAL_ALREADY_USED','SAAS_TRIAL_UNAVAILABLE'],{subscription,environment:nullable(environment)})),
   '422':response('Country, plan or company details not usable.',error([...routing,'COMPANY_COUNTRY_NETWORK_MISMATCH','SAAS_PLAN_NOT_AVAILABLE','SAAS_COMPANY_DETAILS_INVALID'])),
   '503':response('Network unavailable.',error([...unavailable,'SUBSCRIPTION_TRIAL_UNAVAILABLE']))},
  'x-source':'src/api/routes/account/subscription-trial.ts'};

 paths['/api/account/saas-subscriptions'].get = {...scope,tags:['account'],operationId:'getAccountSaasSubscriptions',summary:'Mon abonnement and Mon environnement',
  description:'Contracts of the Customers linked server-side to the account (trial link or Link Pay purchases paid by the account), on the account network only. environments is empty when no site is associated (hide the block).',
  responses:{
   '200':response('Overview.',object({country,today:date,pendingTrial:nullable(string),pendingDomain:nullable(string),subscriptions:array(subscription),environments:array(environment)})),
   '401':response('Not signed in.',error(['UNAUTHORIZED'])),
   '422':response('Residence country missing.',error(routing)),
   '503':response('Network unavailable.',error(unavailable))},
  'x-source':'src/api/routes/account/saas-subscriptions.ts'};

 const checkout = paths['/api/account/subscription-checkout'].post;
 checkout.description += ' KON-147: action "subscribe" {purchaseId, paymentMethod, locale, action, subscription} pays the trial subscription returned by GET /api/account/saas-subscriptions: one Link Pay link at a time per trial (a repeat returns the same link while it is payable), same Customer and site; Frappe opens the Prepaid contract after payment (payment available only after expiry) and reuses the trial site request. Errors: SUBSCRIPTION_NOT_AVAILABLE (404), SUBSCRIPTION_ALREADY_PAID / SUBSCRIPTION_PAYMENT_PROCESSING (409). action "reactivate" is a renewal of an expired paid contract.';
}
