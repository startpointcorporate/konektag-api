import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { expect, it } from 'vitest';
import { routes } from '../../src/api/registry';
it('documents every exported REST operation without inventing routes',()=>{
  const spec=parse(readFileSync('docs/openapi.yaml','utf8'));
  expect(spec.openapi).toBe('3.1.0');
  expect(Object.keys(spec.paths).sort()).toEqual(routes.map(r=>r.path).sort());
  const ids:string[]=[];
  for(const r of routes)for(const method of r.methods){
    const operation=spec.paths[r.path][method.toLowerCase()];expect(operation).toBeDefined();ids.push(operation.operationId);
    for(const key of r.keys)expect(operation.parameters).toContainEqual(expect.objectContaining({name:key,in:'path',required:true}));
  }
  expect(new Set(ids).size).toBe(450);
});

it('publishes the dedicated bus-search contract and demo scenarios',()=>{
  const {paths}=parse(readFileSync('docs/openapi.yaml','utf8'));
  const search=paths['/api/public/bus/search'].get;
  expect(search.security).toEqual([]);
  expect(search.parameters.filter((parameter:any)=>parameter.required).map((parameter:any)=>parameter.name)).toEqual(['origin','destination','date','travelers']);
  expect(search.parameters.find((parameter:any)=>parameter.name==='scenario').schema.enum).toEqual(['success','empty','partial','unavailable']);
  expect(search.responses['200'].content['application/json'].schema.oneOf.map((schema:any)=>schema.properties.status.const)).toEqual(['success','empty','partial']);
  expect(search.responses['503'].content['application/json'].schema.properties.error.const).toBe('BUS_SEARCH_UNAVAILABLE');
});

it('documents Keycloak OAuth2 authorization code for Swagger without replacing existing schemes',()=>{
  const spec=parse(readFileSync('docs/openapi.yaml','utf8'));
  const oauth=spec.components.securitySchemes.keycloakOAuth;
  expect(oauth.type).toBe('oauth2');
  expect(oauth.flows.authorizationCode.authorizationUrl).toBe('https://login.konektag.eu/realms/konektag/protocol/openid-connect/auth');
  expect(oauth.flows.authorizationCode.tokenUrl).toBe('https://login.konektag.eu/realms/konektag/protocol/openid-connect/token');
  expect(spec.components.securitySchemes.session).toBeDefined();
  expect(spec.components.securitySchemes.userApiKey).toBeDefined();
  expect(spec.components.securitySchemes.bearer).toBeDefined();
  expect(spec.paths['/api/auth/me'].get.security).toContainEqual({keycloakOAuth:[]});
  expect(spec.paths['/api/countries'].get.security).toContainEqual({keycloakOAuth:[]});
});

it('documents the published marketplace listing and facets contract',()=>{
  const {paths}=parse(readFileSync('docs/openapi.yaml','utf8'));
  const list=paths['/api/public/marketplace/merchants'].get;
  expect(list.security).toEqual([]);
  expect(list.parameters.find((p:any)=>p.name==='sort').schema).toEqual({type:'string',enum:['name','distance'],default:'name'});
  expect(list.parameters.find((p:any)=>p.name==='limit').schema.maximum).toBe(50);
  expect(list.responses['200'].content['application/json'].schema.required).toContain('sort');
  const listIndexability=list.responses['200'].content['application/json'].schema.properties.items.items.properties.indexability;
  expect(listIndexability.required).toEqual(['classification','isIndexable']);
  expect(listIndexability.properties.classification.enum).toEqual(['merchant','test','demo','draft','unknown']);
  expect(list.responses['503'].content['application/json'].schema.properties.error.const).toBe('PROJECTION_UNAVAILABLE');
  const detail=paths['/api/public/marketplace/merchants/{slug}'].get;
  expect(detail.responses['200'].content['application/json'].schema.required).not.toContain('indexability');
  expect(list.responses['200'].content['application/json'].schema.properties.items.items.required).not.toContain('indexability');
  expect(detail.responses['200'].content['application/json'].schema.properties.indexability).toEqual(listIndexability);
  expect(paths['/api/public/marketplace/facets'].get.responses['200'].content['application/json'].schema.properties.countries.items.properties.cities.items.required).toContain('id');
});

it('publishes the strict current-user identity contract',()=>{
  const {paths}=parse(readFileSync('docs/openapi.yaml','utf8'));
  const route=paths['/api/auth/me'];
  const profile=route.get.responses['200'].content['application/json'].schema;
  expect(profile.required).toContain('identityEditable');
  expect(profile.properties).toHaveProperty('identityEditBlockedReason');
  expect(profile.properties.identityEditBlockedReason.type).toBe('null');
  expect(profile.properties.identityLockDetail.type).toBe('null');
  expect(profile.properties.username.readOnly).toBe(true);
  const [update, challenge]=route.put.requestBody.content['application/json'].schema.oneOf;
  expect(Object.keys(update.properties)).toEqual(expect.arrayContaining(['firstName','lastName','displayName','address','birthDate','country','city','paymentOtpEmail','kSendHistoryEmail','email','phoneNumber','legalCountry','legalDocuments','locale']));
  expect(update.properties).not.toHaveProperty('username');
  expect(update.properties).not.toHaveProperty('password');
  expect(update.properties.currentPassword.writeOnly).toBe(true);
  expect(profile.properties).not.toHaveProperty('currentPassword');
  expect(challenge.required).toEqual(['requestEmailCode']);
  expect(update.additionalProperties).toBe(false);
  expect(route.put.responses['409'].description).toBe('IDENTITY_CONFLICT ou LEGAL_DOCUMENTS_CHANGED');
  expect(paths['/api/account/update-profile'].post.responses).not.toHaveProperty('409');
});

it('publishes the exact KYC admin contract for the Web',()=>{
  const {paths}=parse(readFileSync('docs/openapi.yaml','utf8'));
  const list=paths['/api/admin/kyc'].get;
  expect(list.parameters.find((p:any)=>p.name==='status').schema.enum).toEqual(['pending_review','verified','rejected','processed','all']);
  expect(list.parameters.find((p:any)=>p.name==='country').schema.pattern).toBe('^[A-Z]{2}$');
  const envelope=list.responses['200'].content['application/json'].schema.oneOf[0];
  expect(envelope.required).toEqual(['orders','total','pendingReviewTotal','filters']);
  const order=envelope.properties.orders.items;
  expect(order.required).toContain('hasIdDocument');
  expect(order.properties.hasIdDocument.type).toBe('boolean');
  expect(order.properties).not.toHaveProperty('idDocumentPath');
  const detail=list.responses['200'].content['application/json'].schema.oneOf[1];
  expect(detail.required).toContain('hasIdDocument');
  expect(detail.properties.hasIdDocument.type).toBe('boolean');
  expect(paths['/api/admin/kyc'].post.responses['409'].description).toContain('ALREADY_DECIDED');
  expect(paths['/api/admin/kyc/document'].get.responses['200'].content['application/pdf'].schema.format).toBe('binary');
});

it('declares country on every bus operation, including the read-only price quote',()=>{
  const {paths}=parse(readFileSync('docs/openapi.yaml','utf8'));
  for(const name of ['search','prices','trips','orders','tickets','retry','holds']){
    const method=['search','prices','trips'].includes(name)?'get':'post';
    const op=paths['/api/public/bus/'+name][method];
    expect(op.parameters).toContainEqual(expect.objectContaining({name:'country',in:'query',required:name==='prices'}));
    if(method==='post'){
      const schema=op.requestBody.content['application/json'].schema;
      for(const body of schema.oneOf??[schema]) expect(body.properties.country.pattern).toBe('^[A-Za-z]{2}$');
    }
  }
});
