import { createHash } from 'node:crypto';
import { ReadError } from './file-scope.js';
export const OUTPUT_BYTES = 48_000;
export const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function cursorKey(op:string,args:any){const {cursor,...rest}=args;return digest({op,args:rest});}
export function decodeCursor(cursor:string|undefined,key:string,fingerprint:string):any {
  if(!cursor)return null;
  try {const value=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));if(value.v!==1||value.key!==key||value.fingerprint!==fingerprint)throw Error();return value.position;}
  catch {throw new ReadError('Invalid or stale cursor; repeat the query without cursor');}
}
export const encodeCursor=(key:string,fingerprint:string,position:unknown)=>Buffer.from(JSON.stringify({v:1,key,fingerprint,position})).toString('base64url');
export function offset(value:any){if(!Number.isSafeInteger(value)||value<0||value>100_000_000)throw new ReadError('Invalid cursor offset');return value;}
export function pageRows<T>(rows:T[],start:number,count:number) {
  const values:T[]=[];let bytes=0;
  for(const row of rows.slice(start,start+count)){const size=Buffer.byteLength(JSON.stringify(row));if(values.length&&bytes+size>OUTPUT_BYTES)break;values.push(row);bytes+=size;}
  return values;
}
export const shorten=(text:string,max=2000)=>({text:text.slice(0,max),text_truncated:text.length>max});
