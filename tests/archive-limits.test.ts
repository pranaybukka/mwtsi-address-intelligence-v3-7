import {it,expect} from 'vitest';
import ExcelJS from 'exceljs';
import {createDeflateRaw} from 'node:zlib';
import {NextRequest} from 'next/server';
import {POST} from '../src/app/api/batches/route';
import {GET} from '../src/app/api/template/route';
import {readUploadWorkbook,importWorkbook} from '../src/lib/excel/import';
import {validateWorkbookArchive} from '../src/lib/excel/archive';
type Entry={name:string;data:Buffer;method:number;declared:number};
/** Hand-built ZIP so the central directory can lie about uncompressed sizes. */
function zip(entries:Entry[]){
 const locals:Buffer[]=[],centrals:Buffer[]=[];let offset=0;
 for(const e of entries){const name=Buffer.from(e.name);
  const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);local.writeUInt16LE(e.method,8);local.writeUInt32LE(e.data.length,18);local.writeUInt32LE(e.declared,22);local.writeUInt16LE(name.length,26);
  const central=Buffer.alloc(46);central.writeUInt32LE(0x02014b50,0);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(e.method,10);central.writeUInt32LE(e.data.length,20);central.writeUInt32LE(e.declared,24);central.writeUInt16LE(name.length,28);central.writeUInt32LE(offset,42);
  locals.push(local,name,e.data);centrals.push(central,name);offset+=30+name.length+e.data.length;}
 const cd=Buffer.concat(centrals),eocd=Buffer.alloc(22);eocd.writeUInt32LE(0x06054b50,0);eocd.writeUInt16LE(entries.length,8);eocd.writeUInt16LE(entries.length,10);eocd.writeUInt32LE(cd.length,12);eocd.writeUInt32LE(offset,16);
 return Buffer.concat([...locals,cd,eocd]);
}
/** Streams `bytes` of repetitive XML through deflate without ever holding them in memory. */
async function compressedXml(bytes:number){
 const deflate=createDeflateRaw({level:9});const out:Buffer[]=[];deflate.on('data',c=>out.push(c));
 const chunk=Buffer.alloc(1024*1024,'<c r="A1"><v>0</v></c>');
 for(let left=bytes;left>0;left-=chunk.length)if(!deflate.write(left>=chunk.length?chunk:chunk.subarray(0,left)))await new Promise(r=>deflate.once('drain',r));
 const done=new Promise(r=>deflate.once('end',r));deflate.end();await done;return Buffer.concat(out);
}
const GB=1024*1024*1024;
it('rejects a 1 GB XML entry whose central directory declares size 0 without large memory growth',async()=>{
 const data=await compressedXml(GB);expect(data.length).toBeLessThan(20*1024*1024);
 const bomb=zip([{name:'[Content_Types].xml',data:Buffer.from('<Types/>'),method:0,declared:8},{name:'xl/worksheets/sheet1.xml',data,method:8,declared:0}]);
 global.gc?.();const before=process.memoryUsage();let peak=0;
 const sample=setInterval(()=>{const m=process.memoryUsage();peak=Math.max(peak,m.heapUsed+m.arrayBuffers-before.heapUsed-before.arrayBuffers);},2);
 try{await expect(readUploadWorkbook(bomb,'bomb.xlsx')).rejects.toMatchObject({code:'INVALID_EXCEL_FILE',stage:'ARCHIVE_VALIDATION',message:'Workbook archive expansion exceeds safe limits'});}
 finally{clearInterval(sample);}
 expect(peak).toBeLessThan(64*1024*1024);
},60000);
it('rejects real expansion past 150 MB even when the declared sizes are accurate',async()=>{
 const size=100*1024*1024,data=await compressedXml(size);
 const bomb=zip([{name:'xl/worksheets/sheet1.xml',data,method:8,declared:size},{name:'xl/worksheets/sheet2.xml',data,method:8,declared:size}]);
 await expect(validateWorkbookArchive(bomb)).rejects.toThrow('expansion exceeds safe limits');
},60000);
it('rejects entries whose inflated size differs from the declared size',async()=>{
 const data=await compressedXml(4096);
 await expect(validateWorkbookArchive(zip([{name:'xl/workbook.xml',data,method:8,declared:10}]))).rejects.toThrow('Invalid Excel workbook archive');
});
it('rejects archives with data prepended before the central directory offsets',async()=>{
 const good=Buffer.from(await(await GET()).arrayBuffer());const shifted=Buffer.concat([good.subarray(0,4),Buffer.alloc(64),good.subarray(4)]);
 await expect(validateWorkbookArchive(shifted)).rejects.toThrow();
});
it('rejects central-directory records beyond the EOCD entry count',async()=>{
 const archive=zip([{name:'xl/workbook.xml',data:Buffer.from('<a/>'),method:0,declared:4},{name:'xl/worksheets/sheet1.xml',data:await compressedXml(200*1024*1024),method:8,declared:0}]);
 const eocd=archive.length-22;archive.writeUInt16LE(1,eocd+8);archive.writeUInt16LE(1,eocd+10);
 await expect(validateWorkbookArchive(archive)).rejects.toThrow('Invalid Excel workbook archive');
},60000);
it('rejects overlapping entries before inflating any of them',async()=>{
 // Invalid deflate data: inflating first would fail with 'Invalid compressed workbook entry' instead.
 const data=Buffer.alloc(64,0xff),archive=zip([{name:'xl/workbook.xml',data,method:8,declared:4096},{name:'xl/styles.xml',data,method:8,declared:4096}]);
 const second=archive.length-22-(46+'xl/styles.xml'.length);archive.writeUInt32LE(0,second+42);
 await expect(validateWorkbookArchive(archive)).rejects.toThrow('Invalid Excel workbook archive');
});
it('still rejects macro parts named in the central directory',async()=>{
 await expect(validateWorkbookArchive(zip([{name:'xl/vbaProject.bin',data:Buffer.from('x'),method:0,declared:1}]))).rejects.toThrow('Macros and external links are unsupported');
});
it('rejects the bomb through POST /api/batches before Excel parsing',async()=>{
 const bomb=zip([{name:'xl/worksheets/sheet1.xml',data:await compressedXml(200*1024*1024),method:8,declared:0}]);
 const form=new FormData();form.append('file',new File([bomb],'bomb.xlsx'));
 const response=await POST(new NextRequest('http://localhost/api/batches',{method:'POST',body:form}));
 expect(response.status).toBe(400);expect(await response.json()).toMatchObject({code:'INVALID_EXCEL_FILE',stage:'ARCHIVE_VALIDATION'});
},60000);
it('normal workbooks still pass validation and import',async()=>{
 const template=Buffer.from(await(await GET()).arrayBuffer());
 const result=await validateWorkbookArchive(template);expect(result.entries).toBeGreaterThan(0);expect(result.expanded).toBeGreaterThan(0);
 expect((await importWorkbook(template,'template.xlsx')).length).toBeGreaterThan(0);
 const w=new ExcelJS.Workbook();w.addWorksheet('Raw Test Data').addRows([['Name','Address1','Address2','Address3'],['ACME LTD','1 MAIN ST','LONDON','GB']]);
 const rows=await importWorkbook(Buffer.from(await w.xlsx.writeBuffer()),'acme.xlsx');expect(rows).toHaveLength(1);expect(rows[0].Name).toBe('ACME LTD');
});
