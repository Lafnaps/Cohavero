// Shared PowerShell bridge, no configuration discovery or native engine launch.
import {inspectCodexNative,prepareCodexNativeFile} from '../src/codex-native-write.ts';
try {
  let input='';for await(const part of process.stdin)input+=part;
  const request=JSON.parse(input);
  if(request.action!=='inspect'&&request.action!=='prepare')throw Error('Invalid native file action');
  const result=request.action==='prepare'
    ?{path:prepareCodexNativeFile(request.profileRoot,request.id,request.cacheRoot)}
    :inspectCodexNative(request.profileRoot,request.id,request.marker||'');
  process.stdout.write(JSON.stringify(result));
}catch(error){process.stderr.write(String(error.message));process.exitCode=1;}
