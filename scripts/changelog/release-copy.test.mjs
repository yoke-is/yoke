import {describe,it,expect} from 'vitest';
import {readFileSync,readdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,rmSync,mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {partition} from './build-changelog.mjs';
import {upgradeNotice} from './release-copy.mjs';

const nag='Everyone in a shared room has to update to v0.1.11. Update the host and every guest together before continuing in a room.';
const commit={sha:'a'.repeat(40),date:'2026-12-13T12:00:00Z',pr:null,subject:'Safer room connections',body:'',files:['src/room.ts']};
const entry={commit:commit.sha,title:'Safer rooms',summary:'Rooms reject incompatible clients.',bullets:[],categories:['teams'],changeType:'enhancement'};

describe('release copy',()=>{
 it('keeps coordinated upgrade notices out of model-produced public entries in every field',()=>{
  for(const fields of [{title:nag},{summary:nag},{bullets:[nag]}]){
   const result=partition(JSON.stringify([{...entry,...fields}]),[commit]);
   expect(result.entries).toEqual([]);
   expect(result.held).toEqual([{sha:commit.sha,why:'an operational upgrade notice'}]);
  }
  for(const summary of ['Everyone in the room must update.','All participants need to upgrade to v2.','Upgrade all devices together.','Update the host and every guest together.','Everyone in the room\nmust update to keep working.','Everyone on v0.1.10 must update.','Everyone (e.g. guests) should update.','- Everyone in the room\n  must update.','Everyone in the room\r\nmust update.']){
   expect(partition(JSON.stringify([{...entry,summary}]),[commit]).entries).toEqual([]);
  }
 });
 it('preserves unrelated sentences and bullets about everyone and automatic updates',()=>{
  for(const notes of ['- Everyone sees live cursors.\n- The app should update automatically.','- Everyone sees live cursors.\r\n- The app should update automatically.','Everyone sees live cursors. The app should update automatically.','1. Everyone sees live cursors.\n2. The app should update automatically.','1) Everyone sees live cursors.\n2) The app should update automatically.','Everyone sees cursors, chat, etc. The app should update automatically.','Everyone at Yoke Inc. The app should update automatically.','Everyone sees cursors vs. The app should update automatically.','“Everyone sees cursors.” The app should update automatically.','"Everyone sees cursors." The app should update automatically.','(Everyone sees cursors.) The app should update automatically.','Everyone sees live cursors. "The app should update automatically."','# Everyone sees live cursors\n# The app should update automatically','> Everyone sees live cursors\n> The app should update automatically'])expect(upgradeNotice(notes)).toBe(false);
 });
 it('preserves useful room compatibility facts and feature updates',()=>{
  for(const summary of ['Rooms reject incompatible clients.','Everyone sees live updates in a room.','The updater downloads releases in the background.']){
   expect(partition(JSON.stringify([{...entry,summary}]),[commit]).entries).toHaveLength(1);
  }
 });
 it('never stores the old operational bullet in release source notes',()=>{
  for(const file of readdirSync(new URL('../../docs/releases/',import.meta.url))){
   if(!file.endsWith('.md'))continue;
   expect(upgradeNotice(readFileSync(new URL('../../docs/releases/'+file,import.meta.url),'utf8'))).toBe(false);
  }
 });
 it("has no word the website's copy of the notes can't have",()=>{
  // yoke-website's test/swarm-copy.test.mjs refuses it. These went out before this check did.
  const sent=['v0.1.30.md','v0.1.51.md','v0.1.54.md'], folder=new URL('../../docs/releases/',import.meta.url);
  expect(readdirSync(folder).filter(file=>file.endsWith('.md')&&!sent.includes(file)&&/\bkitchens?\b/i.test(readFileSync(new URL(file,folder),'utf8'))),'say "the software that runs your agents"').toEqual([]);
 });
 it('refuses bad local release notes before building or reading credentials',()=>{
  const root=mkdtempSync(join(tmpdir(),'yoke-local-copy-'));
  try{
   const notes=join(root,'notes.md');writeFileSync(notes,nag);
   let message='';
   try{execFileSync('bash',['scripts/release-local.sh','--notes',notes],{cwd:new URL('../../',import.meta.url),env:{PATH:process.env.PATH},stdio:'pipe',timeout:10000})}
   catch(error){message=String(error.stderr)}
   expect(message).toContain('coordinated upgrade notice');
   expect(message).not.toContain('notarizing');
  }finally{rmSync(root,{recursive:true,force:true})}
 });
 it('refuses bad updater notes before writing an archive or reading a signing key',()=>{
  const root=mkdtempSync(join(tmpdir(),'yoke-release-copy-'));
  try{
   const app=join(root,'Yoke.app');mkdirSync(join(app,'Contents'),{recursive:true});
   writeFileSync(join(app,'Contents','Info.plist'),'placeholder');
   const notes=join(root,'notes.md');writeFileSync(notes,'- **'+nag+'**\n');
   let message='';
   try{execFileSync('bash',['scripts/updater-artifacts.sh',app,join(root,'output')],{env:{...process.env,NOTES_FILE:notes},stdio:'pipe',timeout:10000})}
   catch(error){message=String(error.stderr)}
   expect(message).toContain('coordinated upgrade notice');
   expect(readdirSync(root)).toEqual(['Yoke.app','notes.md']);
  }finally{rmSync(root,{recursive:true,force:true})}
 });
});
