// Generated solid 1x1 pixel, no personal image, EXIF or application metadata.
export const jpeg=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDlKKKK7zhP/9k=','base64');
export function samsungTail() {
  const records=[{type:0x0c51,name:'Samsung_Capture_Info',value:'Screenshot'},
    {type:0x0da1,name:'Fixture',value:'anonymous'}].map(r=>{
      const header=Buffer.alloc(8);header.writeUInt16LE(r.type,2);header.writeUInt32LE(Buffer.byteLength(r.name),4);
      return Buffer.concat([header,Buffer.from(r.name),Buffer.from(r.value)]);
    });
  const data=Buffer.concat(records),directory=Buffer.alloc(12+records.length*12+8);
  directory.write('SEFH');directory.writeUInt32LE(107,4);directory.writeUInt32LE(records.length,8);
  let cursor=0;
  records.forEach((record,i)=>{const at=12+i*12;record.copy(directory,at,0,4);
    directory.writeUInt32LE(data.length-cursor,at+4);directory.writeUInt32LE(record.length,at+8);cursor+=record.length;});
  directory.writeUInt32LE(directory.length-8,directory.length-8);directory.write('SEFT',directory.length-4);
  return {bytes:Buffer.concat([data,directory]),header:data.length};
}
