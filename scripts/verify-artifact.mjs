import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {readFile,writeFile,mkdir,readdir,readlink,realpath} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve,join,dirname,isAbsolute,relative} from 'node:path';
import {promisify} from 'node:util';

const run=promisify(execFile);
const sha=value=>createHash('sha256').update(value).digest('hex');
const readJson=async path=>JSON.parse(await readFile(path,'utf8'));
const fail=message=>{throw Error(message);};
const [command,directory,file,...options]=process.argv.slice(2);
if(!['create','verify'].includes(command)||!directory||!file)fail('Usage: node scripts/verify-artifact.mjs create|verify <directory> <manifest.json> [--test] [--log <file>]');
const root=resolve(directory),manifestPath=resolve(file);

async function dependencies(packageJson){
 const packages=[],seen=new Map();
 async function locate(name,from){
  const require=createRequire(join(from,'package.json'));
  for(const prefix of require.resolve.paths(name)??[]){
   const path=join(prefix,name,'package.json');
   try{await readFile(path);return dirname(await realpath(path));}catch(error){if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;}
  }
  return null;
 }
 async function visit(name,requested,from,optional){
  const directory=await locate(name,from);
  if(!directory){if(optional)return null;fail(`Missing runtime dependency: ${name}`);}
  if(seen.has(directory))return seen.get(directory);
  const id=packages.length;seen.set(directory,id);
  const path=join(directory,'package.json'),bytes=await readFile(path),installed=JSON.parse(bytes);
  if(/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(requested)&&installed.version!==requested)fail(`Dependency version mismatch: ${name}`);
  if(!String(requested).startsWith('npm:')&&installed.name!==name)fail(`Dependency identity mismatch: ${name}`);
  const entry={name:installed.name,version:installed.version,packageSha256:sha(bytes),dependencies:{}};
  packages.push(entry);
  const tree=[];
  async function walk(directory,prefix=''){
   for(const item of (await readdir(directory,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
    if(item.name==='node_modules'||item.name==='.git')continue;
    const path=join(directory,item.name),name=prefix+item.name;
    if(item.isDirectory())await walk(path,name+'/');
    else if(item.isSymbolicLink())tree.push([name,'symlink:'+await readlink(path)]);
    else if(item.isFile())tree.push([name,sha(await readFile(path))]);
   }
  }
  await walk(directory);
  entry.files=tree.length;entry.treeSha256=sha(JSON.stringify(tree));
  const children={...installed.peerDependencies,...installed.dependencies,...installed.optionalDependencies};
  for(const child of Object.keys(children).sort()){
   const optional=child in (installed.optionalDependencies??{})||child in (installed.peerDependencies??{})&&!(child in (installed.dependencies??{}));
   entry.dependencies[child]={requested:children[child],package:await visit(child,children[child],directory,optional)};
  }
  return id;
 }
 const direct={};
 for(const name of Object.keys(packageJson.dependencies??{}).sort())direct[name]={requested:packageJson.dependencies[name],package:await visit(name,packageJson.dependencies[name],root,false)};
 return {scope:'declared runtime dependencies, installed optional dependencies and peers; external dynamic overrides are not included',direct,packages};
}
async function runtime(){
 const value={node:process.versions.node,bun:process.versions.bun??null,executableSha256:sha(await readFile(process.execPath))};
 const at=options.indexOf('--plugin-runtime');
 if(at>=0){
  const binary=resolve(options[at+1]);
  value.plugin={version:(await run(binary,['--version'])).stdout.trim(),executableSha256:sha(await readFile(binary))};
 }
 return value;
}

if(command==='create'){
 const git=async args=>(await run('git',['-C',root,...args],{maxBuffer:5_000_000})).stdout;
 if((await git(['status','--porcelain'])).trim())fail('Commit the tested source before creating a release manifest.');
 const names=(await git(['ls-files','-z'])).split('\0').filter(Boolean);
 const files={};
 for(const name of names){
  if(isAbsolute(name)||name.split(/[\\/]/).includes('..'))fail('Unsafe manifest path.');
  files[name]=sha(await readFile(join(root,name)));
 }
 const packageJson=await readJson(join(root,'package.json'));
 const manifest={schemaVersion:1,name:packageJson.name,version:packageJson.version,commit:(await git(['rev-parse','HEAD'])).trim(),createdAt:new Date().toISOString(),runtime:await runtime(),files,dependencies:await dependencies(packageJson)};
 await mkdir(dirname(manifestPath),{recursive:true});
 await writeFile(manifestPath,JSON.stringify(manifest,null,2)+'\n');
 console.log(JSON.stringify({mode:'create',name:manifest.name,version:manifest.version,commit:manifest.commit,files:names.length,dependencyPackages:manifest.dependencies.packages.length,manifest:manifestPath}));
}else{
 const manifest=await readJson(manifestPath);
 if(manifest.schemaVersion!==1||!manifest.files||!manifest.dependencies)fail('Unsupported manifest.');
 for(const [name,expected] of Object.entries(manifest.files)){
  const path=resolve(root,name);
  const rel=relative(root,path);
  if(isAbsolute(name)||!rel||rel==='..'||rel.startsWith('..\\')||rel.startsWith('../')||isAbsolute(rel))fail('Unsafe manifest path.');
  if(sha(await readFile(path))!==expected)fail(`Artifact file mismatch: ${name}`);
 }
 const packageJson=await readJson(join(root,'package.json'));
 if(packageJson.name!==manifest.name||packageJson.version!==manifest.version)fail('Artifact package identity mismatch.');
 if(JSON.stringify(await dependencies(packageJson))!==JSON.stringify(manifest.dependencies))fail('Artifact dependency manifest mismatch.');
 if(JSON.stringify(await runtime())!==JSON.stringify(manifest.runtime))fail('Artifact verification runtime differs from the tested manifest. Supply the same --plugin-runtime when it was bound.');
 let tests='not requested';
 if(options.includes('--test')){
  const at=options.indexOf('--log'),log=at<0?manifestPath+'.tests.log':resolve(options[at+1]);
  let result,error;
  const runtimeAt=options.indexOf('--plugin-runtime');
  const env={...process.env};
  if(runtimeAt>=0)env.QODER_TEST_BUN=resolve(options[runtimeAt+1]);
  try{result=await run(process.execPath,['--test','--test-concurrency=1'],{cwd:root,env,maxBuffer:20_000_000});}
  catch(caught){error=caught;result=caught;}
  await mkdir(dirname(log),{recursive:true});
  await writeFile(log,String(result.stdout??'')+String(result.stderr??''));
  if(error)fail(`Installed artifact tests failed. See ${log}`);
  tests='passed';
 }
 console.log(JSON.stringify({mode:'verify',name:manifest.name,version:manifest.version,commit:manifest.commit,files:Object.keys(manifest.files).length,dependencies:'matched',tests}));
}
