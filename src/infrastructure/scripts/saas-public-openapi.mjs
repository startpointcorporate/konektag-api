// Explicit contract of the public SaaS catalogue, the anonymous TTC quote and the confirmed
// checkout (KON-147, startpointcorporate/konektag-api#96). Amounts come from ERPNext
// `konektag_360.saas.quote.v1` (startpointcorporate/konektag_360#46).
export function documentSaasPublic(paths) {
 const string = {type:'string'};
 const decimal = {type:'string',pattern:'^[0-9]+(?:\\.[0-9]+)?$',description:'Decimal string at the ERPNext precision of the currency (XAF without decimals).'};
 const object = (properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
 const array = items=>({type:'array',items});
 const country = {type:'string',enum:['FR','CG','LB'],description:'Billing country served by its own Konektag network site.'};
 const optionCode = {type:'string',enum:['REST-USER','REST-SITE','REST-WEB','REST-SOCIAL','REST-SPOT','REST-MATERIEL','REST-INTEGRATION']};
 const quantity = {type:'integer',minimum:1,maximum:1000};
 const selection = array(object({code:optionCode,quantity}));
 selection.maxItems = 20;
 const quote = object({
  version:{type:'string',const:'konektag_360.saas.quote.v1'},country,currency:{...string,pattern:'^[A-Z]{3}$'},plan:string,
  lines:array(object({kind:{type:'string',enum:['plan','option']},code:string,label:string,quantity,unitAmount:decimal,netAmount:decimal})),
  netTotal:decimal,taxTotal:decimal,grandTotal:decimal,taxes:array(object({label:string,amount:decimal})),
  fingerprint:{type:'string',pattern:'^[a-f0-9]{64}$',description:'ERPNext fingerprint of the quote; send it back as quoteFingerprint to confirm this exact TTC.'}});
 quote.description = 'Public view of the ERPNext quote: plan first, then options sorted by code. Internal tax accounts and cost centers are never returned.';
 const reasons = ['SAAS_QUOTE_INPUT_INVALID','SAAS_QUOTE_BILLING_INVALID','SAAS_QUOTE_COMPANY_UNAVAILABLE','SAAS_QUOTE_PLAN_UNAVAILABLE','SAAS_QUOTE_PRICE_LIST_UNAVAILABLE',
  'SAAS_QUOTE_OPTION_UNAVAILABLE','SAAS_QUOTE_OPTION_PRICE_UNAVAILABLE','SAAS_QUOTE_TAX_UNFREEZABLE','SAAS_QUOTE_WRITE_REFUSED'];
 const error = (codes,extra={})=>({type:'object',required:['error'],additionalProperties:false,properties:{error:{type:'string',enum:codes},...extra}});
 const reason = {reason:{type:'string',enum:reasons,description:'ERPNext reason, when the quote is invalid or unavailable.'}};
 const response = (description,schema)=>({description,headers:{'Cache-Control':{schema:{type:'string',const:'no-store'}}},content:{'application/json':{schema}}});
 const routing = ['RESIDENCE_COUNTRY_INVALID','COUNTRY_RULE_NOT_FOUND','SAAS_BILLING_COUNTRY_UNSUPPORTED'];
 const unavailable = ['COUNTRY_RULE_AMBIGUOUS','COUNTRY_RULE_OUTSIDE_KONEKTAG','KONEKTAG_SITE_NOT_CONFIGURED','SUBSCRIPTION_NETWORK_BILLING_UNAVAILABLE'];
 const common = {tags:['public'],security:[],'x-response-schema-scope':'Explicit public SaaS contract (KON-147).'};

 paths['/api/public/saas/catalog'].get = {...common,operationId:'getPublicSaasCatalog',summary:'Public SaaS catalogue of a billing country',
  description:'Anonymous and read-only. Monthly fixed-rate ERPNext Subscription Plans of the network company (currency of the company) and the public options with their availability (enabled sales Item with exactly one current Standard Selling price; usage-priced options are never available). No price is published here: amounts are only given by the quote. No intent, link, subscription, IT request or ERPNext document is created.',
  parameters:[{name:'country',in:'query',required:true,schema:{type:'string',pattern:'^[A-Za-z]{2}$'},description:'ISO billing country; must be served by its own network (FR, CG, LB under the active payment_country_mappings).'}],
  responses:{
   '200':response('Catalogue.',object({country,currency:{...string,pattern:'^[A-Z]{3}$'},plans:array(object({id:{...string,description:'ERPNext Subscription Plan name; send it as plan / planName.'},label:string})),
    options:array(object({code:optionCode,label:string,available:{type:'boolean'},quantity:object({min:{type:'integer',const:1},max:{type:'integer',const:1000}})}))})),
   '400':response('Missing or malformed country.',error(['SAAS_CATALOG_INVALID'])),
   '422':response('Country not served by its own network.',error(routing)),
   '503':response('Routing, network company or ERPNext unavailable.',error([...unavailable,'SAAS_CATALOG_UNAVAILABLE']))},
  'x-source':'src/api/routes/public/saas/catalog.ts','x-error-codes':['SAAS_CATALOG_INVALID',...routing,...unavailable,'SAAS_CATALOG_UNAVAILABLE']};

 paths['/api/public/saas/quote'].post = {...common,operationId:'postPublicSaasQuote',summary:'Anonymous SaaS TTC quote (plan + options + billing country)',
  description:'Calls ERPNext konektag_360.saas.quote.v1: plan price, Standard Selling option prices, ERPNext Tax Rule of the billing place and ERPNext rounding. The browser never sends a price or tax. Strictly read-only: no PostgreSQL business row, checkout intent, Link Pay link, subscription, IT request or ERPNext document. Rate-limited to 120 quotes per peer per 10 minutes.',
  requestBody:{required:true,content:{'application/json':{schema:object({country:{type:'string',pattern:'^[A-Za-z]{2}$'},city:{type:'string',minLength:1,maxLength:140},
   plan:{type:'string',minLength:1,maxLength:140},options:selection})}}},
  responses:{
   '200':response('ERPNext quote.',quote),
   '400':response('Malformed body (unknown field, price field, duplicate-free list > 20, quantity out of 1..1000).',error(['SAAS_QUOTE_INVALID'])),
   '409':response('Quote unavailable in ERPNext: plan, option, price, price list, company or tax cannot be quoted. Nothing is written.',error(['SAAS_QUOTE_UNAVAILABLE'],reason)),
   '422':response('Billing country not served by its own network, or selection rejected by ERPNext (duplicate option, invalid billing place).',error([...routing,'SAAS_QUOTE_INVALID'],reason)),
   '429':{...response('Too many quotes from this peer.',error(['RATE_LIMITED'])),headers:{'Cache-Control':{schema:{type:'string',const:'no-store'}},'Retry-After':{schema:{type:'integer',const:600}}}},
   '503':response('Routing, network company or ERPNext unavailable, or ERPNext answer not matching the contract.',error([...unavailable,'SAAS_QUOTE_SERVICE_UNAVAILABLE']))},
  'x-source':'src/api/routes/public/saas/quote.ts','x-error-codes':['SAAS_QUOTE_INVALID','SAAS_QUOTE_UNAVAILABLE','RATE_LIMITED',...routing,...unavailable,'SAAS_QUOTE_SERVICE_UNAVAILABLE']};

 const checkout = paths['/api/account/subscription-checkout'].post;
 checkout.description += ' KON-147: an initial purchase that sends options and/or quoteFingerprint is resumed from the public quote. The server recomputes the ERPNext TTC (billing city of companyDetails, network country) before any write: without quoteFingerprint it answers 409 SAAS_QUOTE_CONFIRMATION_REQUIRED, with a different fingerprint 409 SAAS_QUOTE_CHANGED, both with the new quote and without creating any intent, link, subscription, IT request or ERPNext document. Sending back the returned fingerprint confirms it: a single Link Pay link is then created for that purchaseId; repeating the same confirmation returns the same link (201) and a different fingerprint for an already linked purchaseId is IDEMPOTENCY_KEY_REUSED. Plan + options is quoted and confirmed but answers 409 SAAS_OPTIONS_CHECKOUT_UNAVAILABLE until konektag_360 publishes the paid activation of multi-line invoices. Calls without options and quoteFingerprint (Mon compte: initial, renew, option) are unchanged.';
 checkout.responses['409'] = response('Quote confirmation required or changed (quote = new ERPNext recap), options not yet purchasable, quote unavailable, link already used for another fingerprint or no longer active.',
  {...error(['SAAS_QUOTE_CONFIRMATION_REQUIRED','SAAS_QUOTE_CHANGED','SAAS_OPTIONS_CHECKOUT_UNAVAILABLE','SAAS_QUOTE_UNAVAILABLE','IDEMPOTENCY_KEY_REUSED','SAAS_LINK_NOT_ACTIVE'],{...reason,quote})});
 checkout['x-error-codes'] = [...new Set([...checkout['x-error-codes'],'SAAS_QUOTE_CONFIRMATION_REQUIRED','SAAS_QUOTE_CHANGED','SAAS_OPTIONS_CHECKOUT_UNAVAILABLE','SAAS_QUOTE_UNAVAILABLE','SAAS_QUOTE_INVALID','SAAS_QUOTE_SERVICE_UNAVAILABLE','IDEMPOTENCY_KEY_REUSED','SAAS_LINK_NOT_ACTIVE'])];
 // Plain copies: shared objects would become YAML aliases and renumber every later one in docs/openapi.yaml.
 for (const [path,method] of [['/api/public/saas/catalog','get'],['/api/public/saas/quote','post'],['/api/account/subscription-checkout','post']])
  paths[path][method] = JSON.parse(JSON.stringify(paths[path][method]));
}
