const city = { type: 'string', minLength: 2, maxLength: 80, pattern: "^[\\p{L}][\\p{L}\\p{M} .'-]{1,79}$" };
const copy = value => structuredClone(value);
const query = {
  type: 'object',
  required: ['origin', 'destination', 'date', 'travelers'],
  properties: {
    origin: copy(city),
    destination: copy(city),
    date: { type: 'string', format: 'date' },
    travelers: { type: 'integer', minimum: 1, maximum: 20 },
  },
  additionalProperties: false,
};
const departure = {
  type: 'object',
  required: ['reference', 'carrier', 'departureTime', 'arrivalTime', 'availableSeats', 'currency', 'totalPrice'],
  properties: {
    reference: { type: 'string' },
    carrier: { type: 'string' },
    logoUrl: { type: 'string', format: 'uri' },
    photoUrl: { type: 'string', format: 'uri-reference' },
    amenities: { type:'object', additionalProperties:false, properties:Object.fromEntries(
      ['air_conditioning','wifi','usb_charging','reclining_seats','onboard_toilets'].map(key=>[key,{type:'boolean'}])) },
    photoIndicative: { type: 'boolean', description: 'Illustrative fleet photo' },
    departureTime: { type: 'string', format: 'date-time' },
    arrivalTime: { type: 'string', format: 'date-time' },
    boardingPoint: { type: 'string' },
    arrivalPoint: { type: 'string' },
    availableSeats: { type: 'integer', minimum: 0 },
    currency: { type: 'string', pattern: '^[A-Z]{3}$' },
    totalPrice: { type: 'integer', minimum: 0, description: 'Total for every traveler in the request, in currency units.' },
    quantityK: { type: "integer", minimum: 1, description: "Total Points K for the trip, from the payment link when available or the approved fare conversion." },
  },
  additionalProperties: false,
};

export function documentBusSearch(paths) {
  documentJourney(paths);
  const operation = paths['/api/public/bus/search']?.get;
  if (!operation) throw new Error('Missing bus search route');
  operation.summary = 'Search bus departures';
  operation.description = 'Dedicated public bus-search facade. Offers are aggregated from registered carriers. Only the internal Web Dev relay has a sandbox provider. Other clients receive 503 until a real carrier is connected. Future carrier integrations implement the provider adapter and call each carrier API directly.';
  operation.security = [];
  operation['x-error-codes'] = ['BUS_SEARCH_UNAVAILABLE'];
  operation.parameters = [
    { name: 'country', in: 'query', required: false, description: 'ISO 3166-1 alpha-2 market. Selects ordered Ticket Supplier search on the internal DEV, DESIGN and production Web relays. Omit for legacy sandbox.', schema: { type: 'string', pattern: '^[A-Za-z]{2}$' } },
    { name: 'origin', in: 'query', required: true, schema: copy(city) },
    { name: 'destination', in: 'query', required: true, schema: copy(city) },
    { name: 'date', in: 'query', required: true, schema: { type: 'string', format: 'date' } },
    { name: 'travelers', in: 'query', required: true, schema: { type: 'integer', minimum: 1, maximum: 20 } },
    { name: 'scenario', in: 'query', required: false, description: 'Dev/test demo scenario. Omit in normal clients.', schema: { type: 'string', enum: ['success', 'empty', 'partial', 'unavailable'], default: 'success' } },
  ];
  const envelope = status => ({
    type: 'object',
    required: ['status', 'query', 'departures', 'warnings', 'demo'],
    properties: {
      status: { type: 'string', const: status },
      query: { ...copy(query), properties: { ...copy(query.properties), country: { type: 'string', pattern: '^[A-Z]{2}$' } } },
      departures: { type: 'array', items: copy(departure) },
      warnings: { type: 'array', items: { type: 'string' } },
      demo: { type: 'boolean' },
    },
    additionalProperties: false,
  });
  operation.responses = {
    '200': {
      description: 'Available departures, an empty result, or a partial response. Departures with fewer seats than travelers are excluded.',
      content: { 'text/event-stream': { schema: { type: 'string', description: 'Opt in with Accept: text/event-stream. JSON data frames: start {type,demo,carriers:[{id,name}]}, result {type,id,state:offers|empty|timeout|error,departures} once per carrier in completion order for legacy searches. With country, searching {id,index,total} then result per supplier in order, done {type,partial}. Same departure schema and opaque booking references as JSON.' } }, 'application/json': { schema: { oneOf: [envelope('success'), envelope('empty'), envelope('partial')] } } },
    },
    '400': {
      description: 'Invalid search criteria.',
      content: { 'application/json': { schema: { type: 'object', required: ['error', 'fields'], properties: { error: { const: 'INVALID_BUS_SEARCH' }, fields: { type: 'object', additionalProperties: { type: 'string' } } } } } },
    },
    '503': {
      description: 'Bus search is disabled or the selected provider is unavailable.',
      content: { 'application/json': { schema: { type: 'object', required: ['error', 'retryable', 'demo'], properties: { error: { const: 'BUS_SEARCH_UNAVAILABLE' }, retryable: { const: true }, demo: { type: 'boolean' } }, additionalProperties: false } } },
    },
  };
  operation['x-demo-data'] = 'Country searches include active transport suppliers regardless of is_demo. The demo flag indicates a directory containing simulated suppliers. Offers are for search only.';
}

function documentJourney(paths) {
  const publicLink = paths['/api/pay/payment-links']?.get;
  if (publicLink) publicLink.description += ' Active public bus checkout links include product=bus for the signed-in trip continuation.';
  const string={type:'string',minLength:1};
  const instant={type:'string',format:'date-time'};
  const object=(properties, required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
  const list=items=>({type:'array',items});
  const country={type:'string',pattern:'^[A-Za-z]{2}$',description:'Search market. Use the same country for every supplier operation. Omit only for the historical sandbox.'};
  const hold=object({holdReference:string,expiresAt:instant,query:{...query,properties:{...query.properties,country}},departure});
  const ticket=object({reference:string,passenger:string});
  const delivery={type:'string',enum:['pending','sent','failed']};
  const fields={...hold.properties,orderReference:string,confirmedAt:instant,tickets:list(ticket)};
  const order=object({...fields,emailStatus:delivery},Object.keys(fields));
  const content=schema=>({'application/json':{schema:JSON.parse(JSON.stringify(schema))}});
  function describe(name,method,summary,description,input,output,success,errors){
    const op=paths['/api/public/bus/'+name][method];
    op.tags=['bus'];
    op.summary=summary;
    op.description=description+' Verified Web DEV and DESIGN relays only. Legacy sandbox without country is DEV only. Caller identity is derived from the server session. Legacy Link Pay only debits the shared Points K balance on confirmation. Tickets are simulated.';
    op.security=[];
    op.parameters=[{name:'X-Bus-Owner',in:'header',required:true,description:'Opaque session or account scope supplied by the trusted relay only.',schema:{type:'string',pattern:'^[a-f0-9]{64}$'}}];
    op.parameters.push({name:'country',in:'query',required:name==='prices',schema:country});
    if (input) for (const body of input.oneOf ?? [input]) body.properties.country=country;
    op.description+=' Supply country once in the query, or in the body for POST requests. Country-specific checkouts use simulated supplier payment and never debit Points K.';
    if(input)op.requestBody={required:true,content:content(input)};
    else delete op.requestBody;
    op.responses={[success]:{description:summary,content:content(output)}};
    for(const [status,label] of Object.entries({401:'Missing session scope',503:'Provider unavailable',...errors}))
      op.responses[status]={description:label,content:content({type:'object',required:['error'],properties:{error:string}})};
    op['x-response-schema-scope']='Dedicated bus provider contract';
  }
  describe('prices','get','Recheck a supplier price','Retrieve the current unit and group price for one departure without holding seats.',null,
    object({...departure.properties,country,demo:{const:true},unitPrice:{type:'integer',minimum:0}},[...departure.required,'country','demo','unitPrice']),200,
    {400:'Invalid selection',404:'Unknown departure',409:'Insufficient seats'});
  const priceOp=paths['/api/public/bus/prices'].get;
  for (const [name,schema] of Object.entries({...query.properties,reference:string})) priceOp.parameters.push({name,in:'query',required:true,schema});
  describe('holds','post','Hold seats','Select an opaque search reference. The provider rechecks available seats and calculates the group total. The carrier sets expiresAt at reservation time, no later than departure. Existing deadlines are fixed. Sandbox defaults are 10 min for Équateur Express and 15 min for Fleuve Voyages. The sandbox short test caps the duration at 5 s.',
    {oneOf:[object({renewOrderReference:string,date:{type:'string',format:'date',description:'A new date is required after departure. Same carrier and local time, subject to availability.'}},['renewOrderReference']),object({...query.properties,reference:string,short:{type:'boolean',default:false},scenario:{type:'string',enum:['success','partial','empty','unavailable']}},[...query.required,'reference'])]},object({...hold.properties,passengers:list(string)},hold.required),201,{400:'Invalid selection',404:'Unknown departure',409:'INSUFFICIENT_SEATS'});
  paths['/api/public/bus/holds'].post.parameters.push({name:'X-Bus-Account',in:'header',required:false,schema:{type:'string',enum:['1']},description:'Required for renewal. Original account only, for a future departure within the retention window of 24 hours of expiry. Returns refreshed prices and passenger names for review.'});
  describe('orders','post','Open or resume a sandbox checkout','One passenger per seat. The hold fixes the order, collection mode and amounts. Resume by orderReference under the original identity. Only the trusted simulator sends notification (raw JSON receipt with id, reference, amount, currency and timestamp in ms) and signature (HMAC-SHA256 hex over paid: followed by notification, five minute tolerance). Supplier mode redirects to the carrier without Link Pay. Konektag issues and emails one network Link Pay URL without a payer session. Payment requires login and verified KYC in Link Pay. The API reconciles the completed transaction server-side. Browser redirects never prove payment.',
    {oneOf:[object({checkoutSession:string,confirmPayment:{type:'boolean',description:'Country checkout on verified staging relays only. False previews the signed session, true confirms simulated payment for the owner.'}}),object({resumeLink:{type:'string',pattern:'^[a-f0-9]{16}$',description:'Authenticated Dev relay only. Save a temporary guest checkout shortcut. This never grants ticket access or proves payment.'}}),object({holdReference:string,checkoutRequired:{type:'boolean',const:true,description:'Sent by the Web relay to prevent immediate issuance on legacy servers. Payment verification is always required.'},email:{type:'string',format:'email',description:'Account profile email from the relay, or guest buyer contact.'},passengers:{...list({type:'string',minLength:2,maxLength:80}),minItems:1,maxItems:20}},['holdReference','email','passengers','checkoutRequired']),object({orderReference:string}),object({notification:string,signature:{type:'string',pattern:'^[a-f0-9]{64}$'}})]},
    {oneOf:[order,object({orderReference:string,amount:{type:'integer'},currency:string,language:string}),object({accepted:{const:true}},['accepted']),...['awaiting_payment','paid_pending_confirmation'].map(status=>object({status:{const:status},orderReference:string,mode:{type:'string',enum:['supplier','konektag']},...(status==='awaiting_payment'?{checkoutUrl:{type:'string',format:'uri'}}:{})}))]},200,{400:'Invalid contact, passengers or notification',422:'Unmapped provider country',404:'Unknown hold',410:'HOLD_EXPIRED',429:'Mail rate limit'});
  paths['/api/public/bus/orders'].post.parameters.push({name:'X-Bus-Account',in:'header',required:false,schema:{type:'string',enum:['1']},description:'Trusted relay only. Bind the ticket link to the signed-in owner.'});
  paths['/api/public/bus/orders'].post.parameters.push({name:'X-Bus-Language',in:'header',required:false,schema:{type:'string',enum:['fr','en'],default:'fr'}});
  describe('tickets','post','Open one order from its personal link','Post the opaque token from the email fragment. An order reference alone grants no access. Signed-in purchases require the same account. Links expire 24 hours after arrival.',object({token:string}),object({...order.properties,carrierPage:{type:'string',format:'uri',pattern:'^https://',description:'Optional carrier generation page, returned only after folder authorization. Treat as private and never log.'}},order.required),200,{403:'Sign in to the purchasing account',404:'Invalid or expired link'});
  for(const name of ['orders','tickets']){
    const op=paths['/api/public/bus/'+name].post;
    op.responses[200].content['application/pdf']={schema:{type:'string',format:'binary'}};
    op.responses[200].content['text/plain']={schema:string};
  }
  describe('retry','post','Retry failed ticket mail','Only the original owner may retry. The saved recipient and original idempotency key cannot be changed.',object({holdReference:string}),object({emailStatus:delivery}),200,{404:'Order not found',410:'Link expired',429:'Retry limit reached'});
  describe('trips','get','List my trips','Pending includes live holds, unpaid checkouts and paid orders awaiting confirmation, plus renewable expired orders. Only the original account sees prefilled names on renewed holds. Closed orders grouped by arrival time. A signed-in Link Pay payer also sees confirmed guest bookings linked to their completed payment by sale ID and transaction ID, independently of the notification address. Guest ticket links remain usable. Partial indicates a missing carrier. The sandbox includes a clearly labelled historical example after confirmation.',null,
    object({pending:list(object({...hold.properties,status:{type:'string',enum:['expired','awaiting_passengers','awaiting_payment','paid_pending_confirmation']},
      passengers:list(string),contactRequired:{type:'boolean'},orderReference:string,checkoutUrl:{type:'string',format:'uri'}},
      ['query','departure','expiresAt','status'])),upcoming:list(order),history:list(order),partial:{type:'boolean'}}),200,{});
  paths['/api/public/bus/trips'].get.parameters.push({name:'X-Bus-Account',in:'header',required:false,schema:{type:'string',enum:['1']}});
}
