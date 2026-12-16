import {createInflateRaw} from 'node:zlib';
export const MAX_ARCHIVE_ENTRIES=10000;
export const MAX_EXPANDED_BYTES=150*1024*1024;
const EOCD=0x06054b50,CENTRAL=0x02014b50,LOCAL=0x04034b50;
class ArchiveLimitError extends Error {}
const limitError=()=>new ArchiveLimitError('Workbook archive expansion exceeds safe limits');
/** Inflates a raw deflate stream counting real output bytes; aborts once `budget` is exceeded. */
function inflatedSize(data:Buffer,budget:number):Promise<number>{
 return new Promise((resolve,reject)=>{let total=0,done=false;const inflate=createInflateRaw();
  const fail=(error:Error)=>{if(done)return;done=true;inflate.destroy();reject(error);};
  inflate.on('data',(chunk:Buffer)=>{total+=chunk.length;if(total>budget)fail(limitError());});
  inflate.on('error',()=>fail(Error('Invalid compressed workbook entry')));
  inflate.on('end',()=>{if(!done){done=true;resolve(total);}});
  inflate.end(data);});
}
/** Validates an untrusted .xlsx ZIP from its end-of-central-directory record and bounds the real
 * inflated size of every entry before JSZip/ExcelJS decompress it. Rejects layouts JSZip would read
 * differently (prepended data, ZIP64, multi-disk, encryption, unknown compression). */
export async function validateWorkbookArchive(buffer:Buffer){
 if(buffer.length<22||buffer.readUInt32LE(0)!==LOCAL)throw Error('Invalid Excel workbook signature');
 let eocd=-1;for(let i=buffer.length-22;i>=Math.max(0,buffer.length-22-0xffff);i--)if(buffer.readUInt32LE(i)===EOCD){eocd=i;break;}
 if(eocd<0)throw Error('Invalid Excel workbook archive');
 const disk=buffer.readUInt16LE(eocd+4),cdDisk=buffer.readUInt16LE(eocd+6),diskEntries=buffer.readUInt16LE(eocd+8),entries=buffer.readUInt16LE(eocd+10);
 const cdSize=buffer.readUInt32LE(eocd+12),cdOffset=buffer.readUInt32LE(eocd+16);
 if(disk||cdDisk||diskEntries!==entries||entries===0xffff||cdSize===0xffffffff||cdOffset===0xffffffff)throw Error('Unsupported workbook archive layout');
 if(!entries||entries>MAX_ARCHIVE_ENTRIES)throw limitError();
 if(cdOffset+cdSize!==eocd)throw Error('Invalid Excel workbook archive');
 let p=cdOffset;const parsed:{method:number;declared:number;start:number;end:number;local:number}[]=[];
 for(let n=0;n<entries;n++){
  if(p+46>eocd||buffer.readUInt32LE(p)!==CENTRAL)throw Error('Invalid Excel workbook archive');
  const flags=buffer.readUInt16LE(p+8),method=buffer.readUInt16LE(p+10),compressed=buffer.readUInt32LE(p+20),declared=buffer.readUInt32LE(p+24);
  const nameLength=buffer.readUInt16LE(p+28),extraLength=buffer.readUInt16LE(p+30),commentLength=buffer.readUInt16LE(p+32),local=buffer.readUInt32LE(p+42);
  const end=p+46+nameLength+extraLength+commentLength;if(end>eocd)throw Error('Invalid Excel workbook archive');
  const name=buffer.subarray(p+46,p+46+nameLength).toString();
  if(/vbaProject|externalLinks\//i.test(name))throw Error('Macros and external links are unsupported');
  if(flags&1)throw Error('Encrypted workbooks are unsupported');
  if(compressed===0xffffffff||declared===0xffffffff||local===0xffffffff)throw Error('Unsupported workbook archive layout');
  if(method!==0&&method!==8)throw Error('Unsupported workbook compression');
  if(local+30>cdOffset||buffer.readUInt32LE(local)!==LOCAL)throw Error('Invalid Excel workbook archive');
  const dataStart=local+30+buffer.readUInt16LE(local+26)+buffer.readUInt16LE(local+28),dataEnd=dataStart+compressed;
  if(dataEnd>cdOffset)throw Error('Invalid Excel workbook archive');
  parsed.push({method,declared,start:dataStart,end:dataEnd,local});p=end;
 }
 // JSZip keeps reading central records while signatures match, so the directory must hold exactly `entries`.
 if(p!==eocd)throw Error('Invalid Excel workbook archive');
 // Disjoint entries bound total inflate input to the upload size before any decompression work.
 const ordered=[...parsed].sort((a,b)=>a.local-b.local);for(let i=1;i<ordered.length;i++)if(ordered[i].local<ordered[i-1].end)throw Error('Invalid Excel workbook archive');
 let expanded=0;
 for(const entry of parsed){
  const budget=MAX_EXPANDED_BYTES-expanded,compressed=entry.end-entry.start;let actual:number;
  if(entry.method===0){actual=compressed;if(actual>budget)throw limitError();}
  else actual=await inflatedSize(buffer.subarray(entry.start,entry.end),budget);
  if(actual!==entry.declared)throw Error('Invalid Excel workbook archive');
  expanded+=actual;
 }
 return {entries,expanded};
}
