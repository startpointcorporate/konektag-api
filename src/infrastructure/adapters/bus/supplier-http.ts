import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { X509Certificate } from 'node:crypto';
import { BusFailure } from '../../../application/bus/contracts.ts';

const directory = '/run/ticket-suppliers';
type Connection = {
  api_url:string; search_path:string; search_method:string; supplier_code:string;
  auth_mode:string; k8s_secret_name?:string|null; api_key_name?:string|null; api_secret_name?:string|null;
};

function invalid():never { throw Error('UNSUPPORTED_SUPPLIER_CONFIGURATION'); }

export function supplierEndpoint(s:Connection, path=s.search_path) {
  // Paths are relative to the configured base, including any tenant prefix.
  const base = new URL(s.api_url);
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?(\/.*)?$/i.test(s.api_url) ||
      /[?#\\%\s]|\/\.{1,2}(\/|$)/.test(s.api_url) || isIP(base.hostname) ||
      !base.hostname.includes('.') || base.hostname.endsWith('.') ||
      !/^\/[a-zA-Z0-9._~/-]+$/.test(path) || /\/\/|\/\.{1,2}(\/|$)/.test(path)) invalid();
  if (!['GET','POST'].includes(s.search_method)) invalid();
  if (s.auth_mode !== 'None' && (s.auth_mode !== 'API Key and Secret' ||
      s.k8s_secret_name !== 'ticket-'+s.supplier_code || s.api_key_name !== 'api-key' ||
      s.api_secret_name !== 'api-secret')) invalid();
  base.pathname = base.pathname.replace(/\/$/,'') + path;
  return base;
}

// Pin the checked IPv4 address to the connection. Public DNS must not reach
// cluster, loopback, metadata or reserved networks. Private services require
// a matching TLS certificate mounted by the operator.
const reserved = new BlockList();
for (const cidr of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8',
  '169.254.0.0/16','172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24',
  '192.168.0.0/16','198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']) {
  const [addr,bits]=cidr.split('/');
  reserved.addSubnet(addr,Number(bits));
}

export async function requestSupplier(s:Connection, query:object, signal:AbortSignal, path?:string, token?:string) {
  const url = supplierEndpoint(s,path);
  const method = path === undefined ? s.search_method : 'POST';
  if (method==='GET') {
    for(const [key,value] of Object.entries(query)) url.searchParams.set(key,String(value));
  }
  const {address} = await lookup(url.hostname,{family:4});
  signal.throwIfAborted();
  const read = async (file:string)=>(await readFile(directory+'/'+file,{encoding:'utf8',signal})).trim();
  let ca:string|undefined;
  if (reserved.check(address)) {
    ca = await read('ca.crt');
    if (!new X509Certificate(ca).checkHost(url.hostname,{wildcards:false})) invalid();
  }
  const headers:Record<string,string> = {accept:'application/json'};
  if (method==='POST') headers['content-type']='application/json';
  if (token) headers['idempotency-key']=token;
  if (s.auth_mode !== 'None') {
    const [key,secret]=await Promise.all([read(s.supplier_code+'/api-key'),read(s.supplier_code+'/api-secret')]);
    if (!key || !secret) invalid();
    headers['x-api-key']=key;
    headers['x-api-secret']=secret;
  }
  return new Promise<unknown>((resolve,reject) => {
    const req=request(url,{method,signal,ca,headers,agent:false,family:4,
      lookup:(_host,_options,done)=>done(null,address,4)}, res=>{
      if (res.statusCode===409) {
        res.resume();
        reject(new BusFailure(409,'SUPPLIER_CONFLICT'));
        return;
      }
      if (![200,201].includes(res.statusCode ?? 0) || !res.headers['content-type']?.startsWith('application/json')) {
        res.destroy();
        reject(Error('SUPPLIER_REJECTED'));
        return;
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('error',reject);
      res.on('data',chunk=>{
        raw += chunk;
        if (raw.length > 262144) res.destroy(Error('SUPPLIER_RESPONSE_TOO_LARGE'));
      });
      res.on('end',()=>{
        try { resolve(JSON.parse(raw)); } catch { reject(Error('INVALID_SUPPLIER_RESPONSE')); }
      });
    });
    req.on('error',reject);
    req.end(method==='GET' ? undefined : JSON.stringify(query));
  });
}
