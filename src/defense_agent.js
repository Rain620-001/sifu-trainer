'use strict';
// Native layout first verified on Sifu build 18739835. Only native logical-input requests.
// InputStack owns tickets. Original abilities own windows, callbacks and settlement.
const AGENT_VERSION='1.0.4',main=Process.mainModule,NIL=ptr(0);
const AGENT_REVISION='platform-neutral-native-layout';
const INPUT_LEAD_SECONDS=0.10; // Input scheduling only; hit geometry stays native.
let profile,native,binding=null,listeners=[],stopping=false,active=0,lastResolve=0,lastError='';
let userWanted={deflect:false,avoid:false},lastRequest=null,lastImpact=null,lastDefense=null,lastDamage=null;
let observationSequence=0;
let settings={structure_threshold:70,structure_threshold_enabled:true},lastMode='off';
// Guard-hold pause: while the player's own guard input is held, auto deflect/dodge stand down.
// key = Windows virtual-key code (0 = none); pad = XInput button mask, 0x10000 = LT, 0x20000 = RT (0 = none).
const guardPause={enabled:false,key:0x20,pad:0,dodgeEnabled:false,dodgeKey:0x10,dodgePad:0,
    held:false,heldGuard:false,heldDodge:false,checkedAt:0,padSlot:-1,padScanAt:0,api:null};
// Grab dodge: with full auto dodge off, still avoid attacks the game marks as avoid-only
// (cannot be guarded/deflected, e.g. grabs). It ignores the guard-hold pause (blocking
// can't stop a grab) but respects the dodge-hold pause.
const grabDodge={enabled:false};
function avoidAll(){return userWanted.avoid&&!guardPaused();}
function grabOnly(){
    if(stopping||!grabDodge.enabled||avoidAll())return false;
    return !(guardPause.dodgeEnabled&&guardPause.heldDodge);
}
// ---- Hack tab -------------------------------------------------------------
// Attack speed: adds our own entry to the game's per-order play-rate multiplier map on the
// player's running attack orders (OrderBase::AddOrUpdatePlayRateMultiplier, vtable slot 0x170).
// No whiff slowdown: when the game starts an OrderAvoided on the player (the curve-driven
// play-rate slowdown after an enemy avoids the player's attack), drop its curve and stop it
// through the game's own RequestStop, exactly like OrderAvoided::OnStart's own early-out.
// Deflect when hit: purely at the moment a hit connects (no inputs, no guard stance beforehand), and
// only for hits that would cost the player health. The game first builds the hit's impact as usual
// (UHitComponent::GenerateImpact); if that real result deals health damage, the impact is rebuilt
// with the player's guard state reading as an open deflect window (setupDeflectWhenHit). Then, while
// the game filters that hit (UDefenseComponent::FilterImpact), the guard state still reads as a
// deflect window and the game's own deflect handler UGuardAbility::OnHitDefense runs for it, exactly
// as it does for a real deflect: weapon catch, the attacker's deflected reaction / interrupt,
// structure damage and structure break (setupDeflectFollowThrough). Blocks that hold, real
// deflects and dodges never reach this. Every value is put back right after.
const hack={attack_speed:1,no_whiff_slowdown:false,applied:new Map(),rateFns:new Map(),
    speed_available:false,whiff_available:false,whiff_cancelled:0,speed_orders:0,error:'',
    requestStop:null,attackUpdater:null,
    deflect_when_hit:false,deflect_all:false,deflect_available:false,deflected_hits:0,full_deflects:0,
    deflectPending:null,deflectRedo:false,generateFn:null,forced:null,onHitDefense:null,
    enemy_praise:false,praise_available:false,praise_played:0,praise_skipped:0,praiseQueue:null,praiseLast:0,
    startConversation:null,praiseOut:null,praiseNames:new Map()};
// Enemy praise: when the player deflects (any deflect, including Deflect when hit) or dodges an attack
// (UDefenseComponent::NotifyAvoidSuccessful), the attacker says one of the game's own "you're
// dominating" barks (conversation BARK_MCDominating, voiced per enemy type). Started on the next engine
// tick through UWGGameplayStatics::BPF_StartConversation, the same entry Blueprints use; the game's
// dialog manager picks the line and never interrupts one already playing. The domination gauge (which
// is also the game's dynamic difficulty) is not touched.
const PRAISE_SIGS={
    startConversation:'48 89 5c 24 18 48 89 6c 24 20 56 41 56 41 57 48 83 ec 60 45 33 ff 45 0f b6 f1 4c 89 39 49 8b d8 48 8b ea 48 8b f1 48 85 d2 0f 84',
    avoidSuccessful:'48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 48 89 7c 24 20 41 54 41 56 41 57 48 83 ec 20 48 8b 99 b0 00 00 00 33 ed 4d 8b f8 4c 8b e2 4c 8b f1 48 85 db'};
const PRAISE_BARK='BARK_MCDominating',PRAISE_COOLDOWN_MS=5000;
const HACK_SIGS={
    avoidedOnStart:'48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 48 89 7c 24 20 41 55 41 56 41 57 48 83 ec 20 48 8b 71 30 48 8b f9 4c 8b 71 48 48 85 f6 74 70 e8',
    requestStop:'f3 0f 11 89 14 01 00 00 c6 81 ca 00 00 00 03 c3',
    addOrUpdateRate:'48 89 5c 24 08 f3 0f 11 4c 24 10 57 48 83 ec 20 8b 41 58 48 8b f9 49 63 d8 3b 81 84 00 00 00'};
function hackScanOne(pattern){
    let hits=[];
    for(const r of main.enumerateRanges('r-x')){hits=hits.concat(Memory.scanSync(r.base,r.size,pattern));if(hits.length>1)break;}
    return hits.length===1?hits[0].address:null;
}
// ---- Extras tab ------------------------------------------------------------
// Domination gauge: the AI's hidden "MC domination" value (FAIManager+0x178) that enemies react to
// (MCDominating / MCDominated barks, combat roles). Read-only. The step is the game's own
// FAIManager::GetDifficultyLevelStep; the thresholds are the UGlobalAISettings defaults for the
// current difficulty (+0x1dc, 4 floats per difficulty), the maximum is +0x5c. Read on the game
// thread at most every 100 ms.
const EXTRAS_SIGS={
    aiManagerSlot:'48 8b 05 ?? ?? ?? ?? 48 85 c0 75 ?? b9 20 02 00 00',  // inlined FAIManager::Get (new 0x220)
    dominationStep:'48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 40 0f 29 74 24 30 48 8b f1 0f 29 7c 24 20 e8 ?? ?? ?? ?? 48 8b d8 48 8b b8 18 01 00 00'};
const EXTRAS_STEP_FALLBACK=['Negative','Neutral','Positive','PositivePlus'];
const extras={available:false,error:'',slot:null,stepFn:null,difficultyFn:null,settingsClassFn:null,
    readAt:0,names:null,gauge:null,max:null,step:null,thresholds:null,difficulty:null};
function setupExtras(){
    try{
        const slots=new Set();let first=null;
        for(const r of main.enumerateRanges('r-x'))for(const h of Memory.scanSync(r.base,r.size,EXTRAS_SIGS.aiManagerSlot)){
            const slot=h.address.add(7).add(h.address.add(3).readS32());slots.add(slot.toString());first=first||slot;}
        if(slots.size!==1)throw Error('AI manager not found in this game build');
        const step=hackScanOne(EXTRAS_SIGS.dominationStep);if(!step)throw Error('domination step code not found in this game build');
        if(step.add(0x43).readU16()!==0x01b1||step.add(0x45).readU8()!==0xe8)throw Error('domination step layout changed');
        const o={scheduling:'exclusive'};
        extras.slot=first;
        extras.stepFn=new NativeFunction(step,'uint8',['pointer'],o);
        extras.settingsClassFn=new NativeFunction(step.add(0x21).add(step.add(0x1d).readS32()),'pointer',[],o);
        extras.difficultyFn=new NativeFunction(step.add(0x4a).add(step.add(0x46).readS32()),'uint8',['uint8'],o);
        extras.available=true;
    }catch(e){extras.available=false;extras.error=String(e);}
}
function extrasStepNames(){
    // The game's own EMcDominationGaugeSteps names (value -> name), read once from its UEnum.
    if(extras.names)return extras.names;
    const objects=profile.objects,count=objects.add(0x24).readS32(),chunks=objects.add(0x10).readPointer(),names={};
    for(let i=0;i<count&&i<5000000;i++){let o;try{const c=chunks.add(Math.floor(i/65536)*8).readPointer();if(c.isNull())continue;o=c.add(i%65536*24).readPointer();}catch(_){continue;}
        if(o.isNull())continue;
        try{if(fname(o.add(0x18).readU32())!=='EMcDominationGaugeSteps')continue;
            if(fname(o.add(0x10).readPointer().add(0x18).readU32())!=='Enum')continue;
            const arr=o.add(0x40).readPointer(),n=o.add(0x48).readS32();
            for(let k=0;k<n&&k<16;k++){const e=arr.add(k*16);names[e.add(8).readS32()]=fname(e.readU32()).replace(/^.*::/,'');}
            break;}catch(_){}}
    return extras.names=names;
}
function maintainExtras(){
    if(!extras.available)return;
    const now=Date.now();if(now-extras.readAt<100)return;extras.readAt=now;
    const mgr=extras.slot.readPointer();
    if(mgr.isNull()){extras.gauge=extras.step=null;return;}
    extras.gauge=mgr.add(0x178).readFloat();
    extras.step=extras.stepFn(mgr);
    const cls=extras.settingsClassFn(),cdo=cls.isNull()?NIL:cls.add(0x118).readPointer();
    if(!cdo.isNull()){
        extras.max=cdo.add(0x5c).readFloat();
        const d=extras.difficultyFn(1);extras.difficulty=d;
        extras.thresholds=d<16?[0,1,2,3].map(i=>cdo.add(0x1dc+d*16+i*4).readFloat()):null;
    }
    if(!extras.names)try{extrasStepNames();}catch(e){extras.names={};}
}
function extrasSnapshot(){
    const names=extras.names||{},nameOf=v=>v===null?null:(names[v]??EXTRAS_STEP_FALLBACK[v]??String(v));
    const r=v=>v===null||v===undefined?null:Math.round(v*100)/100;
    return {available:extras.available,error:extras.error,gauge:r(extras.gauge),max:r(extras.max),step:extras.step,
        step_name:nameOf(extras.step),difficulty:extras.difficulty,thresholds:extras.thresholds?extras.thresholds.map(r):null,
        step_names:extras.thresholds?[0,1,2,3].map(nameOf):null};
}
// Replay recording limit (Extras tab). UReplaySystem::Tick / MustStopRecording stop the replay
// recording when HasReachedMaximumRecordingTime says the replay is as long as the upper bound of the
// USCReplaySettings CDO's recording time range (+0x1a0, 600000 ms = 10 min by default), or when the
// replay's size budget (UReplaySystem+0xd8, if set) runs out. "No limit" raises that upper bound and
// turns the two size checks' jle into jmp. Both go back when it is turned off or the trainer detaches.
const REPLAY_SIGS={
    maxTime:'48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 20 48 8b f1 e8 ?? ?? ?? ?? 48 8b d8 48 8b b8 18 01 00 00 48 85 ff 75 13 48 8b 10 48 8b c8 ff 92 a0 03 00 00 48 8b bb 18 01 00 00 48 8b ce e8 ?? ?? ?? ?? 48 85 c0 74 0a 48 8b c8 e8 ?? ?? ?? ?? eb 03 0f 57 c0 f3 0f 10 15 ?? ?? ?? ?? f3 0f 10 8f ?? ?? 00 00',
    mustStopSize:'48 8b cb e8 ?? ?? ?? ?? 84 c0 75 17 48 83 bb ?? ?? 00 00 00 ?? 15 48 8b cb e8 ?? ?? ?? ?? 48 85 c0 7f 08 b0 01',
    tickSize:'48 8d 4f d8 e8 ?? ?? ?? ?? 84 c0 75 17 48 39 af ?? ?? 00 00 ?? ?? 48 8d 4f d8 e8 ?? ?? ?? ?? 48 85 c0 7f'};
const REPLAY_NO_LIMIT_MS=86400000,REPLAY_DEFAULT_MS=600000;  // 24 h; the game's own default is 10 min
const replay={available:false,error:'',no_limit:false,staticClass:null,rangeOff:0,sites:[],patched:false,
    cdo:null,original:null,limitMs:null,checkedAt:0};
function setupReplayLimit(){
    try{
        const fnAddr=hackScanOne(REPLAY_SIGS.maxTime);if(!fnAddr)throw Error('replay time limit code not found in this game build');
        const rangeOff=fnAddr.add(0x5f).readU32();if(rangeOff<0x100||rangeOff>0x1000)throw Error('replay time limit layout changed');
        const sites=[];
        for(const [name,callAt] of [['mustStopSize',3],['tickSize',4]]){
            const at=hackScanOne(REPLAY_SIGS[name]);if(!at)throw Error('replay size check not found in this game build');
            if(!at.add(callAt+5).add(at.add(callAt+1).readS32()).equals(fnAddr))throw Error('replay size check layout changed');
            const site=at.add(20),b=site.readU8();if(b!==0x7e&&b!==0xeb)throw Error('replay size check layout changed');
            sites.push(site);
        }
        replay.staticClass=new NativeFunction(fnAddr.add(0x17).add(fnAddr.add(0x13).readS32()),'pointer',[],{scheduling:'exclusive'});
        replay.rangeOff=rangeOff;replay.sites=sites;
        replay.patched=sites.some(s=>s.readU8()===0xeb);  // left patched by a trainer that did not get to clean up
        replay.available=true;
    }catch(e){replay.available=false;replay.error=String(e);}
}
function replayPatchSites(on){
    for(const s of replay.sites){const want=on?0xeb:0x7e;if(s.readU8()!==want)Memory.patchCode(s,1,code=>code.writeU8(want));}
    replay.patched=on;
}
function maintainReplayLimit(){  // game thread, at most every 500 ms
    if(!replay.available)return;
    const now=Date.now();if(now-replay.checkedAt<500)return;replay.checkedAt=now;
    const cls=replay.staticClass(),cdo=cls.isNull()?NIL:cls.add(0x118).readPointer();
    if(cdo.isNull())return;
    const slot=cdo.add(replay.rangeOff);
    if(replay.cdo&&!replay.cdo.equals(cdo)){replay.cdo=null;replay.original=null;}
    if(replay.no_limit){
        if(replay.original===null){const v=slot.readFloat();replay.original=v>=REPLAY_NO_LIMIT_MS?REPLAY_DEFAULT_MS:v;replay.cdo=cdo;}
        if(slot.readFloat()<REPLAY_NO_LIMIT_MS)slot.writeFloat(REPLAY_NO_LIMIT_MS);
        if(!replay.patched)replayPatchSites(true);
    }else{
        if(replay.original!==null){slot.writeFloat(replay.original);replay.original=null;replay.cdo=null;}
        else if(slot.readFloat()>=REPLAY_NO_LIMIT_MS)slot.writeFloat(REPLAY_DEFAULT_MS);  // left raised by an earlier trainer run
        if(replay.patched)replayPatchSites(false);
    }
    replay.limitMs=slot.readFloat();
}
function restoreReplayLimit(){  // on detach; plain memory writes, any thread
    try{if(replay.cdo&&replay.original!==null)replay.cdo.add(replay.rangeOff).writeFloat(replay.original);}catch(_){}
    replay.original=null;replay.cdo=null;
    try{if(replay.patched)replayPatchSites(false);}catch(_){}
}
// Offline sign-in popup (Extras tab). When an online sign-in attempt fails, UBaseStartMenu::OnLoginComplete
// calls LocalPlayer->SetControllerId(StartMenu+0x3e0) and then WarnContinueWithoutSave ("If you continue
// without signing in, your progress will not be saved."). The start menu stays bound to sign-in results,
// so a failed retry while offline does this mid-level: the popup covers the fight and the controller id
// change can leave the player unable to move. While "block" is on AND the player is in a level, the first
// 8 bytes of that failure branch become "add rsp,0x60; pop rdi; pop rsi; pop rbp; ret". In menus the
// original code is back, so the start menu can still offer to continue without signing in.
const LOGIN_SIG='40 55 56 57 48 83 ec 60 49 8b f1 8b ea 48 8b f9 45 84 c0 75 3b 49 8b 01 49 8b c9 ff 50 28 84 c0 75 2e ?? ?? ?? ?? ?? ?? ?? ?? ?? ?? 00 00 8b 97 ?? ?? 00 00 48 8b c8 4c 8b 00 41 ff 90 ?? ?? 00 00 48 8b cf 48 83 c4 60 5f 5e 5d e9';
const LOGIN_FAIL_ORIG=[0x48,0x8b,0x07,0x48,0x8b,0xcf,0xff,0x90],LOGIN_FAIL_SKIP=[0x48,0x83,0xc4,0x60,0x5f,0x5e,0x5d,0xc3];
const loginPopup={available:false,error:'',block:false,site:null,patched:false,blocked:0,shown:0,checkedAt:0};
function setupLoginPopup(){
    try{
        const fn=hackScanOne(LOGIN_SIG);if(!fn)throw Error('sign-in popup code not found in this game build');
        const site=fn.add(0x22),cur=Array.from(new Uint8Array(site.readByteArray(8))),same=a=>a.every((v,i)=>cur[i]===v);
        if(!same(LOGIN_FAIL_ORIG)&&!same(LOGIN_FAIL_SKIP))throw Error('sign-in popup layout changed');
        loginPopup.site=site;loginPopup.patched=same(LOGIN_FAIL_SKIP);  // patched = left by a trainer that did not clean up
        // Count failed sign-in results (read-only; the patch above does the blocking).
        listeners.push(Interceptor.attach(fn,{onEnter(args){
            if(args[2].toUInt32()&0xff)return;
            if(loginPopup.patched)loginPopup.blocked++;else loginPopup.shown++;}}));
        loginPopup.available=true;
    }catch(e){loginPopup.available=false;loginPopup.error=String(e);}
}
function loginPatch(on){
    const bytes=on?LOGIN_FAIL_SKIP:LOGIN_FAIL_ORIG;
    Memory.patchCode(loginPopup.site,8,code=>code.writeByteArray(bytes));loginPopup.patched=on;
}
function maintainLoginPopup(){  // game thread (never inside OnLoginComplete), at most every 250 ms
    if(!loginPopup.available)return;
    const now=Date.now();if(now-loginPopup.checkedAt<250)return;loginPopup.checkedAt=now;
    const want=loginPopup.block&&valid(binding);
    if(want!==loginPopup.patched)loginPatch(want);
}
function restoreLoginPopup(){try{if(loginPopup.patched)loginPatch(false);}catch(_){}}
function loginPopupSnapshot(){
    return {available:loginPopup.available,error:loginPopup.error,block:loginPopup.block,active:loginPopup.patched,
        blocked:loginPopup.blocked,shown:loginPopup.shown};
}
// Dead bodies (Extras tab). After a dead enemy's respawn delay, UCharacterHealthComponent::UpdateDeathState
// unspawns it (ASCCharacter::BPF_Unspawn) and the game puts an ASCCharacterImpostor in its place: a copy
// of the body in its last pose. While a fight has a limiter registered, FSCCharacterImpostorsManager::
// VerifyImpostorCount hides impostors over a cap (BPE_OnHideDueToDisplayLimit), which is the body
// disappearing. "Keep" turns the jle that skips hiding (count <= cap) into jmp. Arena mode's
// UDespawnComponent also destroys a dead AI once it is off screen and far away; its jbe before the
// destroy becomes jmp too.
// "Push": impostors carry FSCRagdollComponentService, which wakes the body's ragdoll physics and pushes
// the closest moveable bone when the player moves into it, tuned by a USCRagdollConfigDB asset (weak
// pointer at service+0x50). The trainer finds the asset(s) by listening to the service's OnUpdate for a
// moment now and then, and makes the push easier to set off and stronger. The asset's own values go back
// when "push" is turned off or the trainer detaches.
const CORPSE_SIGS={
    impostorLimit:'33 ff 48 89 7d df 48 89 7d e7 e8 ?? ?? ?? ?? 8b 05 ?? ?? ?? ?? 84 db 8d 48 ff 0f 44 c8 39 4d e7 ?? ?? ?? ?? ?? ?? 48 8b ce e8',
    arenaDespawn:'f3 0f 58 d9 0f 2f 9b ?? ?? 00 00 ?? 22 48 8b 03 33 d2 48 8b cb ff 90 ?? ?? 00 00 48 8b 8b b0 00 00 00 48 8d 55 10 c6 45 10 00 e8',
    ragdollUpdate:'48 89 5c 24 10 56 48 83 ec 30 48 8b d9 0f 29 74 24 20 48 83 c1 50 0f 28 f1 e8 ?? ?? ?? ?? 84 c0 0f 84 ?? ?? ?? ?? 48 8d 4b 50 e8 ?? ?? ?? ?? 48 83 78 58 00 0f 84 ?? ?? ?? ?? 80 3d ?? ?? ?? ?? 00 0f 84'};
// USCRagdollConfigDB floats (offsets from the game's reflection data) and what "push" makes of them.
const RAGDOLL_FIELDS=[
    ['detection_radius',0x30,v=>v*1.5],          // m_fDetectionRadius
    ['bone_detection_radius',0x34,v=>v*1.5],     // m_fBoneDetectionRadius
    ['force_factor',0x48,v=>v*3],                // m_fForceFactor
    ['delay_between_impulses',0x4c,v=>Math.min(v,0.15)],  // m_fDelayBetweenImpulses (one cooldown for all bodies)
    ['min_player_velocity',0x50,v=>Math.min(v,20)],       // m_fMinimumPlayerVelocity (walking is enough)
    ['detection_frequency',0x60,v=>Math.min(v,0.05)],     // m_fDetectionFrequency (seconds between checks)
    ['delay_before_sleep',0x64,v=>Math.max(v,4)]];        // m_fDelayBeforeSleep (physics stays on this long)
const corpse={available:false,error:'',keep:false,limitSite:null,limitOrig:null,limitSkip:null,limitPatched:false,
    arenaSite:null,arenaPatched:false,checkedAt:0,
    push:false,pushAvailable:false,pushError:'',updateFn:null,timer:null,probe:null,probeStarted:0,nextProbe:0,samples:new Set(),
    configs:new Map()};
function le32(v){return [v&255,(v>>>8)&255,(v>>>16)&255,(v>>>24)&255];}
function setupBodies(){
    try{
        const lim=hackScanOne(CORPSE_SIGS.impostorLimit);if(!lim)throw Error('body display limit not found in this game build');
        const site=lim.add(0x20);let target;
        if(site.readU8()===0x0f&&site.add(1).readU8()===0x8e)target=site.add(6).add(site.add(2).readS32());
        else if(site.readU8()===0xe9&&site.add(5).readU8()===0x90){target=site.add(5).add(site.add(1).readS32());corpse.limitPatched=true;}
        else throw Error('body display limit layout changed');
        corpse.limitSite=site;
        corpse.limitOrig=[0x0f,0x8e,...le32(target.sub(site.add(6)).toInt32())];
        corpse.limitSkip=[0xe9,...le32(target.sub(site.add(5)).toInt32()),0x90];
        const arena=hackScanOne(CORPSE_SIGS.arenaDespawn);
        if(arena){const b=arena.add(11).readU8();if(b!==0x76&&b!==0xeb)throw Error('arena despawn layout changed');
            corpse.arenaSite=arena.add(11);corpse.arenaPatched=b===0xeb;}
        corpse.available=true;
    }catch(e){corpse.available=false;corpse.error=String(e);}
    try{
        const upd=hackScanOne(CORPSE_SIGS.ragdollUpdate);if(!upd)throw Error('body push code not found in this game build');
        corpse.updateFn=upd;corpse.pushAvailable=true;
        corpse.timer=setInterval(corpseProbeTick,250);  // hook changes happen here, never inside a game-thread callback
    }catch(e){corpse.pushAvailable=false;corpse.pushError=String(e);}
}
function corpseWrite(site,bytes){Memory.patchCode(site,bytes.length,code=>code.writeByteArray(bytes));}
function corpseArenaPatch(on){
    const want=on?0xeb:0x76;if(corpse.arenaSite.readU8()!==want)corpseWrite(corpse.arenaSite,[want]);
    corpse.arenaPatched=on;
}
function ragdollConfigAlive(c){try{return identity(c.ptr)===c.id;}catch(_){return false;}}
function ragdollConfigWrite(c,tuned){
    for(const [name,off,fn] of RAGDOLL_FIELDS)c.ptr.add(off).writeFloat(tuned?fn(c.orig[name]):c.orig[name]);
    c.tuned=tuned;
}
function ragdollTakeSamples(){
    for(const key of corpse.samples){
        try{
            const cfg=weak(ptr(key).add(0x50));if(cfg.isNull()||corpse.configs.has(cfg.toString()))continue;
            if(!isA(cfg,'SCRagdollConfigDB'))continue;
            const orig={};
            for(const [name,off] of RAGDOLL_FIELDS){const v=cfg.add(off).readFloat();if(!Number.isFinite(v)||v<0||v>1e7)throw Error('ragdoll settings look wrong');orig[name]=v;}
            corpse.configs.set(cfg.toString(),{ptr:cfg,id:identity(cfg),orig,tuned:false});
        }catch(e){corpse.pushError=String(e);}
    }
    corpse.samples.clear();
}
function maintainBodies(){  // game thread, at most every 250 ms
    const now=Date.now();if(now-corpse.checkedAt<250)return;corpse.checkedAt=now;
    if(corpse.available){
        if(corpse.keep!==corpse.limitPatched){corpseWrite(corpse.limitSite,corpse.keep?corpse.limitSkip:corpse.limitOrig);corpse.limitPatched=corpse.keep;}
        if(corpse.arenaSite&&corpse.keep!==corpse.arenaPatched)corpseArenaPatch(corpse.keep);
    }
    if(!corpse.pushAvailable)return;
    if(corpse.samples.size)ragdollTakeSamples();
    for(const [key,c] of corpse.configs){
        if(!ragdollConfigAlive(c)){corpse.configs.delete(key);continue;}  // asset unloaded with its level
        if(corpse.push!==c.tuned)ragdollConfigWrite(c,corpse.push);
    }
}
// Short listen on the push service's update to learn which settings asset(s) the bodies use (JS timer).
function corpseProbeTick(){
    if(stopping)return;
    try{
        const now=Date.now();
        if(corpse.probe&&(corpse.samples.size>=8||now-corpse.probeStarted>1500||!corpse.push)){corpse.probe.detach();corpse.probe=null;}
        if(corpse.push&&!corpse.probe&&now>=corpse.nextProbe){
            corpse.probe=Interceptor.attach(corpse.updateFn,{onEnter(args){if(corpse.samples.size<8)corpse.samples.add(args[0].toString());}});
            corpse.probeStarted=now;corpse.nextProbe=now+20000;
        }
    }catch(e){corpse.pushError=String(e);}
}
function restoreBodies(){  // on detach; plain memory writes, any thread
    if(corpse.timer){clearInterval(corpse.timer);corpse.timer=null;}
    try{if(corpse.probe){corpse.probe.detach();corpse.probe=null;Interceptor.flush();}}catch(_){}
    for(const c of corpse.configs.values())try{if(c.tuned&&ragdollConfigAlive(c))ragdollConfigWrite(c,false);}catch(_){}
    try{if(corpse.limitSite&&corpse.limitPatched){corpseWrite(corpse.limitSite,corpse.limitOrig);corpse.limitPatched=false;}}catch(_){}
    try{if(corpse.arenaSite&&corpse.arenaPatched)corpseArenaPatch(false);}catch(_){}
}
function corpseSnapshot(){
    const first=corpse.configs.values().next().value,r=v=>Math.round(v*100)/100;
    return {available:corpse.available,error:corpse.error,keep:corpse.keep,keep_active:corpse.limitPatched,arena:!!corpse.arenaSite,
        push:corpse.push,push_available:corpse.pushAvailable,push_error:corpse.pushError,configs:corpse.configs.size,
        tuned:[...corpse.configs.values()].filter(c=>c.tuned).length,
        original:first?Object.fromEntries(Object.entries(first.orig).map(([k,v])=>[k,r(v)])):null};
}
function replaySnapshot(){
    return {available:replay.available,error:replay.error,no_limit:replay.no_limit,patched:replay.patched,
        limit_ms:replay.limitMs===null?null:Math.round(replay.limitMs),
        default_ms:replay.original!==null?Math.round(replay.original):(replay.limitMs!==null&&replay.limitMs<REPLAY_NO_LIMIT_MS?Math.round(replay.limitMs):null)};
}
function setupHacks(p){
    try{
        const vt=p.orderVtable;
        hack.attackUpdater=vt.add(0x1d0).readPointer();
        const add=vt.add(0x170).readPointer();
        const expected=HACK_SIGS.addOrUpdateRate.split(' ').map(v=>parseInt(v,16));
        const actual=new Uint8Array(add.readByteArray(expected.length));
        hack.speed_available=expected.every((v,i)=>v===actual[i]);
        if(!hack.speed_available)hack.error='attack play-rate slot changed';
    }catch(e){hack.speed_available=false;hack.error=String(e);}
    try{
        const start=hackScanOne(HACK_SIGS.avoidedOnStart),stop=hackScanOne(HACK_SIGS.requestStop);
        if(start&&stop){
            hack.requestStop=new NativeFunction(stop,'void',['pointer','float']);
            listeners.push(Interceptor.attach(start,{onEnter(args){this.order=args[0];},onLeave(){
                if(!hack.no_whiff_slowdown||stopping)return;
                try{
                    const b=binding;if(!valid(b))return;
                    const order=this.order;if(!eq(order.add(0x30).readPointer(),b.pawn))return;
                    order.add(0x1b8).writeS32(-1);order.add(0x1bc).writeS32(0);  // FWeakObjectPtr::Reset (slowdown curve)
                    hack.requestStop(order,0);
                    hack.whiff_cancelled++;
                }catch(e){hack.error=String(e);}
            }}));
            hack.whiff_available=true;
        }else hack.error=hack.error||'whiff slowdown code not found in this game build';
    }catch(e){hack.whiff_available=false;hack.error=String(e);}
}
// GenerateImpact(hitComponent, hit, request, impact): the guard checks it must still contain.
const DEFLECT_SIGS={backCheck:'41 80 be a1 02 00 00 00',   // cmp byte [defense+0x2a1],0  (guards from behind)
    guardRead:'41 0f b6 86 a3 02 00 00',                       // movzx eax,byte [defense+0x2a3] (0 none, 1 guard, 2 deflect)
    deflectableBit:'8b 88 34 02 00 00 d1 e9'};                  // mov ecx,[row+0x234]; shr ecx,1 (deflectable)
function deflectRestore(p){
    // Put back only what still holds the trainer's value (the game may have changed it meanwhile).
    if(!p)return;
    if(p.guard!==null&&p.defense.add(0x2a3).readU8()===2)p.defense.add(0x2a3).writeU8(p.guard);
    if(p.back!==null&&p.defense.add(0x2a1).readU8()===1)p.defense.add(0x2a1).writeU8(p.back);
    if(p.row&&p.row.add(0x234).readU32()===(p.matrix|2))p.row.add(0x234).writeU32(p.matrix);
}
const IMPACT_SIZE=0xc0;  // FImpactResult: plain data (no heap members), see FImpactResult::FImpactResult
function setupDeflectWhenHit(p){
    try{
        const body=new Uint8Array(p.generate.readByteArray(0x1000)),find=sig=>{
            const want=sig.split(' ').map(v=>parseInt(v,16));let hits=0;
            for(let i=0;i+want.length<=body.length;i++)if(want.every((v,j)=>body[i+j]===v))hits++;
            return hits===1;};
        for(const [name,sig] of Object.entries(DEFLECT_SIGS))if(!find(sig))throw Error('deflect-when-hit code changed ('+name+')');
        hack.generateFn=new NativeFunction(p.generate,'void',['pointer','pointer','pointer','pointer','pointer'],{scheduling:'exclusive'});
        listeners.push(Interceptor.attach(p.generate,{onEnter(args){
            this.hit=null;
            if(!hack.deflect_when_hit||hack.deflectRedo||stopping||!gameThread())return;
            try{
                const b=binding;if(!valid(b)||!eq(args[0].add(0xb0).readPointer(),b.pawn))return;
                // The impact as the caller handed it in, so a rebuild starts from the same state.
                this.hit={b,args:[args[0],args[1],args[2],args[3],args[4]],fresh:args[3].readByteArray(IMPACT_SIZE)};
            }catch(e){hack.error=String(e);}
        },onLeave(){
            const h=this.hit;if(!h)return;this.hit=null;
            try{
                const impact=h.args[3];
                if(impact.readU8()!==1)return;                      // no impact built (hit not valid)
                if(impact.add(0x1e).readU8()===2)return;            // the game's own deflect
                if(!(impact.add(4).readFloat()>0))return;           // blocked or harmless: no health lost
                const b=h.b;if(!valid(b))return;
                const row=native.getRow(h.args[2].add(0x110),1);if(row.isNull())return;
                const matrix=row.add(0x234).readU32();
                if(!(matrix&2)&&!hack.deflect_all)return;           // the game says this attack can't be deflected
                const real=impact.readByteArray(IMPACT_SIZE),d=b.defense;
                const s={defense:d,guard:null,back:null,row:null,matrix};
                const guard=d.add(0x2a3).readU8(),back=d.add(0x2a1).readU8();
                if(guard!==2){d.add(0x2a3).writeU8(2);s.guard=guard;}
                if(back===0){d.add(0x2a1).writeU8(1);s.back=0;}
                if(!(matrix&2)){row.add(0x234).writeU32(matrix|2);s.row=row;}
                hack.deflectPending=s;hack.deflectRedo=true;active++;
                try{
                    impact.writeByteArray(h.fresh);
                    hack.generateFn(...h.args);
                }finally{
                    active--;hack.deflectRedo=false;
                    deflectRestore(s);if(hack.deflectPending===s)hack.deflectPending=null;
                }
                // Keep the rebuilt impact only if it really is a deflect; otherwise the game's own result stands.
                if(impact.readU8()===1&&impact.add(0x1e).readU8()===2){hack.deflected_hits++;hack.forced={impact,frame:gameFrame};}
                else impact.writeByteArray(real);
            }catch(e){hack.error=String(e);}
        }}));
        hack.deflect_available=true;
    }catch(e){hack.deflect_available=false;hack.error=hack.error||String(e);}
}
// Extra FilterImpact work runs inside the agent's one FilterImpact listener: with this Frida build a
// third listener on the same function silently loses every onLeave (checked: 3 listeners, 0 exits).
const filterImpactExtras=[];
function setupDeflectFollowThrough(p){
    // FilterImpact(defense, hit, request, ?, impact, dismissReason) broadcasts the hit to the Guard
    // ability; OnHitDefense(guard, hit, impact, request, dismissReason) is that receiver.
    try{
        hack.onHitDefense=new NativeFunction(p.guardDefense,'void',['pointer','pointer','pointer','pointer','pointer'],{scheduling:'exclusive'});
        filterImpactExtras.push({name:'deflect_follow_through',onEnter(args){
            this.follow=null;
            const f=hack.forced;if(!f||stopping||!gameThread()||!eq(args[4],f.impact))return;
            hack.forced=null;
            try{
                const b=binding;if(!valid(b)||!eq(args[0],b.defense)||f.frame!==gameFrame)return;
                const d=b.defense,guard=d.add(0x2a3).readU8(),s={defense:d,guard:null,back:null,row:null,matrix:0};
                if(guard!==2){d.add(0x2a3).writeU8(2);s.guard=guard;hack.deflectPending=s;}
                this.follow={b,s,hit:args[1],request:args[2],impact:args[4],reason:args[5],callbacks:stats.guard_callbacks};
            }catch(e){hack.error=String(e);}
        },onLeave(){
            const f=this.follow;if(!f)return;this.follow=null;
            try{
                const b=f.b;
                if(stats.guard_callbacks!==f.callbacks)hack.full_deflects++;  // the game's own Guard handler already ran
                else if(f.reason.readU8()===0&&f.impact.add(0x1e).readU8()===2&&valid(b)&&!b.guard.add(0x330).readPointer().isNull()){
                    active++;
                    try{hack.onHitDefense(b.guard,f.hit,f.impact,f.request,f.reason);}finally{active--;}
                    hack.full_deflects++;
                }
            }catch(e){hack.error=String(e);}
            finally{deflectRestore(f.s);if(hack.deflectPending===f.s)hack.deflectPending=null;}
        }});
    }catch(e){hack.error=hack.error||String(e);}
}
function praiseName(name){
    // FNAME_Find only (never adds names); not cached while missing, the level may load it later.
    const known=hack.praiseNames.get(name);if(known)return known;
    if(!mods.fn)return null;
    mods.scratch.writeU64(0);mods.fn.fname(mods.scratch,Memory.allocUtf16String(name),0);
    const value=mods.scratch.readU64();if(value.and(0xffffffff).equals(0))return null;
    hack.praiseNames.set(name,value);return value;
}
function queuePraise(b,request){
    if(!hack.enemy_praise||stopping||hack.praiseQueue)return;
    const attacker=weak(request.add(0xe4));
    if(attacker.isNull()||eq(attacker,b.pawn))return;
    hack.praiseQueue={attacker,b,frame:gameFrame};
}
function playPraise(){
    // Engine tick, game thread, outside any hit processing.
    const q=hack.praiseQueue;hack.praiseQueue=null;
    if(!q||!hack.enemy_praise||!hack.startConversation)return;
    const now=Date.now();if(now-hack.praiseLast<PRAISE_COOLDOWN_MS){hack.praise_skipped++;return;}
    const b=binding;if(!valid(b)||b!==q.b)return;
    try{identity(q.attacker);}catch(_){return;}                              // attacker gone
    if(q.attacker.add(0x1338).readPointer().isNull())return;               // not an AI fighter (no bark table)
    const name=praiseName(PRAISE_BARK);if(!name){hack.praise_skipped++;return;}
    const out=hack.praiseOut;out.writeU64(0);
    active++;
    try{hack.startConversation(out,q.attacker,name,0,b.pawn,0,0,0);}finally{active--;}
    if(!out.readU64().equals(0)){hack.praise_played++;hack.praiseLast=now;}
    else hack.praise_skipped++;                                            // another line was playing
}
function setupPraise(p){
    try{
        const start=hackScanOne(PRAISE_SIGS.startConversation),avoid=hackScanOne(PRAISE_SIGS.avoidSuccessful);
        if(!start||!avoid)throw Error('enemy praise code not found in this game build');
        hack.startConversation=new NativeFunction(start,'void',['pointer','pointer','uint64','uint8','pointer','uint8','uint8','uint8'],{scheduling:'exclusive'});
        hack.praiseOut=Memory.alloc(16);
        // NotifyAvoidSuccessful(defense, request, result): an attack the player avoided.
        listeners.push(Interceptor.attach(avoid,{onEnter(args){
            if(!hack.enemy_praise||stopping||!gameThread())return;
            try{const b=binding;if(valid(b)&&eq(args[0],b.defense))queuePraise(b,args[1]);}catch(e){hack.error=String(e);}
        }}));
        // FilterImpact(defense, hit, request, ?, impact, reason): a hit on the player that ends as a deflect.
        filterImpactExtras.push({name:'enemy_praise',onEnter(args){
            this.praise=null;
            if(!hack.enemy_praise||stopping||!gameThread())return;
            try{const b=binding;if(valid(b)&&eq(args[0],b.defense))this.praise={b,request:args[2],impact:args[4]};}catch(e){hack.error=String(e);}
        },onLeave(){
            const s=this.praise;if(!s)return;this.praise=null;
            try{if(s.impact.add(0x1e).readU8()===2)queuePraise(s.b,s.request);}catch(e){hack.error=String(e);}
        }});
        hack.praise_available=true;
    }catch(e){hack.praise_available=false;hack.error=hack.error||String(e);}
}
function hackRateFn(order){
    const f=order.readPointer().add(0x170).readPointer(),key=f.toString();
    let fnc=hack.rateFns.get(key);
    if(!fnc){fnc=new NativeFunction(f,'int',['pointer','float','int']);hack.rateFns.set(key,fnc);}
    return fnc;
}
function maintainHacks(){
    // Engine tick is never inside GenerateImpact: anything still pending missed its restore.
    if(hack.deflectPending){const s=hack.deflectPending;hack.deflectPending=null;deflectRestore(s);}
    hack.forced=null;  // a rebuilt impact is filtered in the same frame or not at all
    if(hack.praiseQueue)try{playPraise();}catch(e){hack.error=String(e);}
    if(!hack.speed_available)return;
    const want=hack.attack_speed;
    if(want===1&&hack.applied.size===0)return;
    const b=binding;if(!valid(b)){hack.applied.clear();return;}
    const orders=b.pawn.add(0x870).readPointer();if(orders.isNull())return;
    const manager=orders.add(0x248),array=manager.add(0xa8).readPointer(),count=manager.add(0xb0).readS32();
    if(count<0||count>256||(count&&array.isNull()))return;
    const seen=new Set();
    for(let i=0;i<count;i++){
        const order=array.add(i*16).readPointer();if(order.isNull())continue;
        if(!eq(order.readPointer().add(0x1d0).readPointer(),hack.attackUpdater))continue;  // attack-type orders only
        if(!eq(order.add(0x30).readPointer(),b.pawn))continue;                            // the player's own
        const key=order+':'+order.add(0x38).readU8();seen.add(key);
        const entry=hack.applied.get(key);
        if(entry&&entry.value===want)continue;
        const id=hackRateFn(order)(order,want,entry?entry.id:-1);
        hack.applied.set(key,{id,value:want});
    }
    for(const key of [...hack.applied.keys()])if(!seen.has(key))hack.applied.delete(key);
    hack.speed_orders=seen.size;
}

// Modifiers: the game's own Advanced Settings effects (Modifiers & Cheats), run by the trainer.
// The game keeps two lists in FSCCheatManager: "activated" (what its menu shows, what it saves in the
// profile, and what its UI uses for "progress not saved" / cheat notices) and "applied" (what is in
// effect; gameplay code checks this one). Trainer modifiers are only *applied*: for each one the agent
// makes sure the cheat's CheatData object exists (the game only builds those for cheats on in its menu,
// and ApplyCheat quietly does nothing without one), briefly activates it (so the game hands the cheat its
// argument), applies it with the game's own non-forced ApplyCheat, and deactivates it again in the same
// call. They never stay in the activated
// list or the save. The game drops applied cheats on every map load, so the agent re-applies them right
// after the game's own ApplyCheats, and retries twice a second while the game refuses (CanApplyCheat).
// Player movesets: the game's combo rules check the *activated* list (BPF_IsCheatActivated) for the
// Movesets combos, and the pause-menu move list does the same for single-move swaps. For the trainer's
// own Cheat.MoveSet.* modifiers that query answers "yes", so the moves work like the menu versions.
// With "force" on (default), a modifier the game refuses is applied with bForceApply while the player
// is in gameplay, so it takes effect on the spot instead of waiting for the game's preferred moment.
// All calls run on the game thread (start of UGameEngine::Tick, or inside the game's ApplyCheats).
const MOD_SIGS={
    activate:'48 89 4c 24 08 48 83 ec 28 48 89 74 24 48 48 8b f2 48 89 7c 24 20 e8 ?? ?? ?? ?? 48 8d 54 24 30 48 8b f8 48 8d 88 90 00 00 00 e8 ?? ?? ?? ?? 83 7e 08 01',
    deactivate:'48 89 4c 24 08 53 48 83 ec 20 e8 ?? ?? ?? ?? 45 33 c0 48 8d 54 24 30 48 8b d8 48 8d 88 90 00 00 00 e8 ?? ?? ?? ?? 48 8d 8b d0 00 00 00 48 8d 54 24 30',
    apply:'48 89 5c 24 10 48 89 74 24 20 48 89 4c 24 08 57 48 83 ec 20 0f b6 f2 e8 ?? ?? ?? ?? 48 8b f8 48 8d 48 08 e8 ?? ?? ?? ?? 48 8b d8 48 85 c0 74 2b',
    unapply:'48 89 5c 24 20 48 89 4c 24 08 57 48 83 ec 20 e8 ?? ?? ?? ?? 48 8b f8 48 8d 48 08 e8 ?? ?? ?? ?? 48 8b d8 48 85 c0 74 75 33 d2 48 89 74 24 40 48 8b c8',
    isApplied:'48 89 5c 24 10 48 89 4c 24 08 57 48 83 ec 20 48 8b d9 e8 ?? ?? ?? ?? 33 d2 8b cb 48 8b f8 e8 ?? ?? ?? ?? 84 c0 0f 94 c2 83 7c 24 34 00 0f 95 c1',
    isActivated:'48 89 5c 24 10 48 89 4c 24 08 57 48 83 ec 20 48 8b d9 e8 ?? ?? ?? ?? 48 8b c8 48 8b 10 ff 92 80 00 00 00 33 d2 8b cb 48 8b f8 e8 ?? ?? ?? ?? 84 c0',
    fname:'48 89 5c 24 08 57 48 83 ec 30 48 8b d9 48 89 54 24 20 33 c9 41 8b f8 4c 8b da 44 8b d1 4c 8b ca 48 85 d2 74 1e 0f b7 02 66 85 c0 74 16 0f 1f 00',
    applyAll:'40 55 41 56 41 57 48 83 ec 20 4c 8b f1 44 0f b6 fa 48 83 c1 08 e8 ?? ?? ?? ?? 48 8b e8 48 85 c0 74 74 4d 8b 06 49 8b ce 48 89 5c 24 48 48 89 74 24 50',
    hasApplied:'48 83 ec 28 e8 ?? ?? ?? ?? 83 b8 b8 00 00 00 00 0f 9f c0 48 83 c4 28 c3',
    malloc:'48 89 5c 24 08 57 48 83 ec 20 48 8b f9 8b da 48 8b 0d ?? ?? ?? ?? 48 85 c9 75 0c e8 ?? ?? ?? ?? 48 8b 0d ?? ?? ?? ?? 48 8b 01 44 8b c3 48 8b d7',
    // FSCCheatManager::CreateCheatData(this, const FGameplayTag&): builds the cheat's CheatData object from
    // the settings' class map and stores it in the settings' instance map (what ApplyCheat looks up).
    create:'40 53 41 56 41 57 48 83 ec 60 48 8b 99 88 00 00 00 4c 8b f2 4c 8b f9 48 85 db 0f 84 ?? ?? ?? ?? 48 8b 5b 10 48 85 db 0f 84 ?? ?? ?? ?? 8b 43 30 3b 43 5c'};
// ApplyCheat -> internal apply (call at +0x3c) -> settings GetCheatData lookup (call at +0x3e); prologues checked.
const MOD_INTERNAL_HEAD=[0x40,0x53,0x41,0x56,0x41,0x57,0x48,0x83,0xec,0x50,0x48,0x8b,0x81,0x88,0x00,0x00,0x00];
const MOD_LOOKUP_HEAD=[0x48,0x89,0x5c,0x24,0x10,0x57,0x48,0x83,0xec,0x20,0x8b,0x81,0xd0,0x00,0x00,0x00];
// offset of each helper's leading `call FSCCheatManager::Get`
const MOD_GET_CALL={activate:0x16,deactivate:0xa,apply:0x17,unapply:0xf,isApplied:0x12,isActivated:0x12,hasApplied:0x4};
const MOD_TAG=/^Cheat\.[A-Za-z0-9.]{1,60}$/;
const MOD_ARG=/^[A-Za-z0-9._ -]{0,64}$/;
const mods={available:false,error:'',fn:null,instance:null,tags:new Map(),owned:new Map(),wanted:null,
    clear:[],frame:0,passes:0,refused:[],forced:[],last_pass:0,force:true,wantForce:null,busy:false,moves:new Set(),
    created:new Set(),no_data:[],uiAsk:0,spoof_error:'',held:[],settleAt:[],settled:0,settleArm:false,sawIntro:false,levelStartAt:0};
const MOD_ASSIST_YIELD=new Set(['Cheat.AutoAvoid','Cheat.AutoDeflect']);
// Progression cheats the level's own start-up flow rebuilds from the player's save (e.g. after
// "restart this hideout" the skills are re-locked a moment after the cheats were applied at level start,
// so Unlock All Skills - and the custom moves that sit on skill slots - stop working). For game-menu
// cheats the flow sees them as activated; trainer-run ones are applied once more after the level has
// settled. Only these: re-applying e.g. Starting Age or Golden Weapon could double their effect.
const MOD_SETTLE_TAGS=new Set(['Cheat.UnlockAllSkills','Cheat.LockAllSkills',
    'Cheat.UnlockAllShrineEffects','Cheat.LockAllShrinesEffects']);
const MOD_SETTLE_DELAYS_MS=[3000,10000];
// Levels that open with an intro cinematic (e.g. "restart this hideout") rebuild progression when the
// player gets control, so the re-applies are timed from the first player action after that cinematic.
const MOD_SETTLE_AFTER_CONTROL_MS=[1500,8000],MOD_SETTLE_WINDOW_MS=120000;
function modPlayerAction(name){
    if(!mods.settleArm||!name)return;
    if(Date.now()-mods.levelStartAt>MOD_SETTLE_WINDOW_MS){mods.settleArm=false;return;}
    if(name==='Cinematic'){mods.sawIntro=true;return;}
    if(!mods.sawIntro)return;
    mods.settleArm=false;mods.sawIntro=false;
    const now=Date.now();mods.settleAt=MOD_SETTLE_AFTER_CONTROL_MS.map(d=>now+d);
}
function modFindNative(className,funcName){
    // One-time walk of the object array for a native UFunction; returns its exec thunk (UFunction::Func).
    const objects=profile.objects,count=objects.add(0x24).readS32(),chunks=objects.add(0x10).readPointer();
    if(count<1||count>5000000)return null;
    for(let i=0;i<count;i++){
        let o;try{const c=chunks.add(Math.floor(i/65536)*8).readPointer();if(c.isNull())continue;o=c.add(i%65536*24).readPointer();}catch(_){continue;}
        if(o.isNull())continue;
        try{
            if(fname(o.add(0x18).readU32())!==funcName)continue;
            const cls=o.add(0x10).readPointer(),outer=o.add(0x20).readPointer();
            if(cls.isNull()||outer.isNull()||fname(cls.add(0x18).readU32())!=='Function'||fname(outer.add(0x18).readU32())!==className)continue;
            const func=o.add(0xd8).readPointer();
            return func.compare(main.base)>0&&func.compare(main.base.add(main.size))<0?func:null;
        }catch(_){}
    }
    return null;
}
function modCallsTarget(p,target,span){
    for(let off=0;off<span;off++)
        if(p.add(off).readU8()===0xe8&&eq(p.add(off+5).add(p.add(off+1).readS32()),target))return true;
    return false;
}
function modCallTarget(p,off){
    if(p.add(off).readU8()!==0xe8)throw Error('modifier helper layout changed');
    return p.add(off+5).add(p.add(off+1).readS32());
}
function setupModifiers(){
    try{
        const a={};
        for(const [name,pattern] of Object.entries(MOD_SIGS)){a[name]=hackScanOne(pattern);if(!a[name])throw Error('modifier code not found in this game build ('+name+')');}
        const get=modCallTarget(a.isApplied,MOD_GET_CALL.isApplied);
        for(const [name,off] of Object.entries(MOD_GET_CALL))
            if(!eq(modCallTarget(a[name],off),get))throw Error('modifier helpers disagree ('+name+')');
        const head=[0x48,0x83,0xec,0x28,0x48,0x8b,0x05],got=new Uint8Array(get.readByteArray(7));
        if(!head.every((v,i)=>v===got[i]))throw Error('cheat manager accessor changed');
        mods.instance=get.add(11).add(get.add(7).readS32());
        const internal=modCallTarget(a.apply,0x3c),lookup=modCallTarget(internal,0x3e);
        const sameHead=(p,want)=>{const b=new Uint8Array(p.readByteArray(want.length));return want.every((v,i)=>v===b[i]);};
        if(!sameHead(internal,MOD_INTERNAL_HEAD)||!sameHead(lookup,MOD_LOOKUP_HEAD))throw Error('cheat data lookup changed');
        const o={scheduling:'exclusive'};
        mods.fn={activate:new NativeFunction(a.activate,'void',['uint64','pointer'],o),
            deactivate:new NativeFunction(a.deactivate,'void',['uint64'],o),
            apply:new NativeFunction(a.apply,'void',['uint64','uint8'],o),
            unapply:new NativeFunction(a.unapply,'void',['uint64'],o),
            isApplied:new NativeFunction(a.isApplied,'uint8',['uint64'],o),
            isActivated:new NativeFunction(a.isActivated,'uint8',['uint64'],o),
            fname:new NativeFunction(a.fname,'pointer',['pointer','pointer','int'],o),
            malloc:new NativeFunction(a.malloc,'pointer',['uint64','uint32'],o),
            create:new NativeFunction(a.create,'void',['pointer','pointer'],o),
            lookup:new NativeFunction(lookup,'pointer',['pointer','pointer'],o)};
        mods.scratch=Memory.alloc(16);
        mods.tagRef=Memory.alloc(8);
        // Right after the game (re)applies its own cheats for a new map, re-apply the trainer's.
        listeners.push(Interceptor.attach(a.applyAll,{onLeave(){
            if(stopping)return;
            // A level just started: plan the settle re-applies (see MOD_SETTLE_TAGS).
            const now=Date.now();mods.settleAt=MOD_SETTLE_DELAYS_MS.map(d=>now+d);
            mods.levelStartAt=now;mods.settleArm=true;mods.sawIntro=false;
            if(mods.owned.size)try{modPass(true);mods.forced=[];}catch(e){mods.error=String(e);}}}));
        // Trainer movesets count as "activated" for the game's combo checks (see top of this section),
        // but never for the game's menus: its Modifiers screen sets each Movesets spinner from this query
        // and then calls ActivateCheat for whatever it shows, which would save the trainer's moveset into
        // the game's own modifier list and profile (and count it as a cheat). Blueprint calls come in
        // through BPF_IsCheatActivated; when the calling object is a UserWidget (menus) or the cheat settings
        // (Randomizer reroll) the real answer is kept. Gameplay callers (combo transitions, the player
        // character, native combat code) still get "yes".
        // Without that entry point the spoof stays off (movesets then only work via the game's menu).
        try{
            const exec=modFindNative('CheatManagerBlueprintHelper','BPF_IsCheatActivated');
            if(!exec||!modCallsTarget(exec,a.isActivated,0x120))throw Error('BPF_IsCheatActivated not found');
            listeners.push(Interceptor.attach(exec,{
                onEnter(args){
                    this.ui=false;
                    if(!mods.moves.size)return;
                    try{const caller=args[1].add(0x18).readPointer();
                        this.ui=!caller.isNull()&&(isA(caller,'UserWidget')||isA(caller,'SCCheatManagerSettings'));}
                    catch(_){this.ui=true;}  // unknown caller: answer truthfully
                    if(this.ui)mods.uiAsk++;},
                onLeave(){if(this.ui)mods.uiAsk--;}}));
            listeners.push(Interceptor.attach(a.isActivated,{
                onEnter(args){this.key=mods.busy||mods.uiAsk>0||!mods.moves.size?null:args[0].toString();},
                onLeave(ret){if(this.key&&!(ret.toInt32()&0xff)&&mods.moves.has(this.key))ret.replace(ptr(1));}}));
            mods.spoof_moves=true;
        }catch(e){mods.spoof_moves=false;mods.spoof_error=String(e);}
        // The game's "any cheats in effect?" query (used by an achievement) ignores trainer modifiers.
        try{
            listeners.push(Interceptor.attach(a.hasApplied,{onLeave(ret){
                if(!mods.owned.size||!(ret.toInt32()&0xff))return;
                try{const applied=modTagList(mods.instance.readPointer().add(0xb0));
                    if(applied.length&&applied.every(t=>mods.owned.has(t)))ret.replace(ptr(0));}catch(_){}
            }}));
            mods.hide_applied=true;
        }catch(e){mods.hide_applied=false;}
        mods.available=true;
    }catch(e){mods.available=false;mods.error=String(e);}
}
function modTag(name){
    if(mods.tags.has(name))return mods.tags.get(name);
    const text=Memory.allocUtf16String(name);
    mods.scratch.writeU64(0);
    mods.fn.fname(mods.scratch,text,0);  // FNAME_Find: never adds names to the game's name table
    const value=mods.scratch.readU64();
    const tag=value.and(0xffffffff).equals(0)?null:value;
    mods.tags.set(name,tag);return tag;
}
function modArgument(text){
    // FString passed by value: the helper copies it, then frees the buffer with FMemory::Free,
    // so a non-empty argument must live in the game's own allocator.
    const arg=Memory.alloc(16);
    if(!text){arg.writeByteArray(new Array(16).fill(0));return arg;}
    const count=text.length+1,data=mods.fn.malloc(count*2,0);
    if(data.isNull())throw Error('game allocator failed');
    data.writeUtf16String(text);
    arg.writePointer(data);arg.add(8).writeS32(count);arg.add(12).writeS32(count);
    return arg;
}
function modCheatData(tag){
    // The game only builds a cheat's CheatData object for cheats on in its own menu (at profile load, and
    // again whenever it rebuilds its cheat settings). ApplyCheat silently does nothing without one, so
    // build it for trainer modifiers the same way the game does for its level-start difficulty cheat.
    const mgr=mods.instance.readPointer();if(mgr.isNull())return false;
    const holder=mgr.add(0x88).readPointer();if(holder.isNull())return false;
    const settings=holder.add(0x10).readPointer();if(settings.isNull())return false;
    mods.tagRef.writeU64(tag);
    if(!mods.fn.lookup(settings,mods.tagRef).isNull())return true;
    mods.fn.create(mgr,mods.tagRef);
    if(mods.fn.lookup(settings,mods.tagRef).isNull())return false;
    mods.created.add(tag.toString());
    return true;
}
function modApplyOwned(name,arg,force){
    const tag=modTag(name);if(!tag)throw Error('the game does not know '+name);
    if(mods.fn.isApplied(tag))return true;
    if(mods.fn.isActivated(tag)&&!force)return false;  // also on in the game's own menu: the game applies it itself
    if(!modCheatData(tag)){if(!mods.no_data.includes(name))mods.no_data.push(name);return false;}
    const game=!!mods.fn.isActivated(tag);
    if(!game)mods.fn.activate(tag,modArgument(arg));
    try{mods.fn.apply(tag,force?1:0);}finally{if(!game)mods.fn.deactivate(tag);}
    return !!mods.fn.isApplied(tag);
}
function modInGameplay(){
    try{return !!binding&&valid(binding);}catch(_){return false;}
}
function modDrop(name,alsoGame){
    const tag=modTag(name);if(!tag)return;
    const game=!!mods.fn.isActivated(tag);
    if(game&&!alsoGame)return;  // the game's own menu still wants it
    if(mods.fn.isApplied(tag))mods.fn.unapply(tag);
    if(game)mods.fn.deactivate(tag);
}
function modSetMoves(){
    const keys=new Set();
    for(const name of mods.owned.keys())
        if(name.startsWith('Cheat.MoveSet.')){const tag=modTag(name);if(tag)keys.add(ptr(tag.toString()).toString());}
    mods.moves=keys;
}
function modPass(fromGame){
    const was=mods.busy;mods.busy=true;
    try{modPassInner(fromGame);}finally{mods.busy=was;}
}
function modPassInner(fromGame){
    // Inside the game's own ApplyCheats (map start) never force: that's the game's normal moment.
    const force=!fromGame&&mods.force&&modInGameplay(),refused=[];
    // The game's Guard auto modifiers set the same native flags the trainer's own auto deflect/dodge
    // stands down for. While F7/F8 assist is on, trainer-run ones are held off so the assist keeps working;
    // they come back on the next pass after both are off. (On in the game's own menu: left alone.)
    const yieldToAssist=userWanted.deflect||userWanted.avoid,held=[];
    mods.no_data=[];
    for(const [name,arg] of mods.owned){
        if(yieldToAssist&&MOD_ASSIST_YIELD.has(name)){modDrop(name,false);held.push(name);continue;}
        if(modApplyOwned(name,arg,false))continue;
        if(force&&modApplyOwned(name,arg,true)){if(!mods.forced.includes(name))mods.forced.push(name);continue;}
        refused.push(name);
    }
    mods.forced=mods.forced.filter(n=>mods.owned.has(n));
    mods.refused=refused;mods.held=held;mods.passes++;mods.last_pass=mods.frame;
}
function maintainModifiers(){
    if(!mods.available)return;
    mods.frame++;
    if(mods.wantForce!==null){mods.force=mods.wantForce;mods.wantForce=null;}
    if(mods.wanted){
        const wanted=mods.wanted;mods.wanted=null;
        mods.busy=true;
        try{for(const name of mods.owned.keys())if(!wanted.has(name)||wanted.get(name)!==mods.owned.get(name))modDrop(name,false);}
        finally{mods.busy=false;}
        mods.owned=wanted;modSetMoves();
        modPass();mods.error='';
        return;
    }
    if(mods.clear.length){
        const names=mods.clear.splice(0);
        mods.busy=true;
        try{for(const name of names)if(!mods.owned.has(name))modDrop(name,true);}finally{mods.busy=false;}
        return;
    }
    // After a level start: once in gameplay, take the trainer's progression cheats off and put them
    // back on, so they win over the level's own start-up setup (see MOD_SETTLE_TAGS).
    if(mods.settleAt.length&&Date.now()>=mods.settleAt[0]&&modInGameplay()){
        mods.settleAt.shift();
        const names=[...mods.owned.keys()].filter(n=>MOD_SETTLE_TAGS.has(n));
        if(names.length){
            mods.busy=true;
            try{for(const name of names){const tag=modTag(name);if(tag&&!mods.fn.isActivated(tag)&&mods.fn.isApplied(tag))mods.fn.unapply(tag);}}
            finally{mods.busy=false;}
            mods.settled++;
            modPass();
            return;
        }
    }
    // Re-apply after map loads/respawns and retry ones the game refused; ~2x per second.
    if(mods.owned.size&&mods.frame-mods.last_pass>=30)modPass();
}
function modTagList(container){
    const data=container.readPointer(),count=container.add(8).readS32(),out=[];
    if(data.isNull()||count<=0||count>512)return out;
    for(let i=0;i<count;i++){
        const e=data.add(i*8),n=e.add(4).readU32();
        try{const name=fname(e.readU32())+(n?'_'+(n-1):'');if(name.startsWith('Cheat.'))out.push(name);}catch(_){}
    }
    return out;
}
function modSnapshot(){
    const out={available:mods.available,error:mods.error,pending:(mods.wanted?1:0)+mods.clear.length,passes:mods.passes,
        owned:Object.fromEntries(mods.owned),refused:mods.refused,forced:mods.forced,force:mods.force,in_gameplay:modInGameplay(),moves_spoofed:mods.moves.size,game_active:[],applied:[],hide_applied:!!mods.hide_applied,
        no_data:mods.no_data,data_created:mods.created.size,spoof_moves:!!mods.spoof_moves,spoof_error:mods.spoof_error,held:mods.held,settled:mods.settled};
    try{
        if(mods.available){
            const manager=mods.instance.readPointer();
            if(!manager.isNull()){out.game_active=modTagList(manager.add(0x90));out.applied=modTagList(manager.add(0xb0));}
        }
    }catch(e){out.read_error=String(e);}
    return out;
}
function unguardable(matrix){return !!(matrix&1)&&!(matrix&2);}
const wanted={get deflect(){return userWanted.deflect&&!guardPaused();},
    get avoid(){return avoidAll()||grabOnly();},get avoidAll(){return avoidAll();},get grabOnly(){return grabOnly();}};
function guardApi(){
    if(guardPause.api)return guardPause.api;
    const api={key:null,pad:null,state:null};
    try{api.key=new NativeFunction(Process.getModuleByName('user32.dll').getExportByName('GetAsyncKeyState'),'int16',['int']);}catch(_){}
    try{
        let m=null;
        for(const n of ['xinput1_4.dll','xinput1_3.dll','xinput9_1_0.dll']){m=Process.findModuleByName(n);if(m)break;}
        if(!m)m=Module.load('xinput1_4.dll');
        api.pad=new NativeFunction(m.getExportByName('XInputGetState'),'uint32',['uint32','pointer']);
        api.state=Memory.alloc(16);
    }catch(_){api.pad=null;}
    return guardPause.api=api;
}
function guardPadRead(api){
    const read=slot=>api.pad(slot,api.state)===0;
    if(guardPause.padSlot<0||!read(guardPause.padSlot)){
        guardPause.padSlot=-1;
        const now=Date.now();
        if(now-guardPause.padScanAt<1000)return null;  // disconnected slots are slow to query; rescan at most 1/s
        guardPause.padScanAt=now;
        for(let slot=0;slot<4;slot++)if(read(slot)){guardPause.padSlot=slot;break;}
        if(guardPause.padSlot<0)return null;
    }
    return {buttons:api.state.add(4).readU16(),lt:api.state.add(6).readU8(),rt:api.state.add(7).readU8()};
}
function padMaskHeld(st,mask){
    return !!(st&&mask&&((mask&0xffff&st.buttons)||((mask&0x10000)&&st.lt>40)||((mask&0x20000)&&st.rt>40)));
}
function guardPaused(){
    if(!(guardPause.enabled||guardPause.dodgeEnabled)||stopping)return false;
    const now=Date.now();
    if(now-guardPause.checkedAt<4)return guardPause.held;
    guardPause.checkedAt=now;
    let heldGuard=false,heldDodge=false;
    try{
        const api=guardApi(),down=vk=>!!(vk&&api.key&&(api.key(vk)&0x8000));
        if(guardPause.enabled)heldGuard=down(guardPause.key);
        if(guardPause.dodgeEnabled)heldDodge=down(guardPause.dodgeKey);
        const gp=guardPause.enabled?guardPause.pad:0,dp=guardPause.dodgeEnabled?guardPause.dodgePad:0;
        if(api.pad&&((gp&&!heldGuard)||(dp&&!heldDodge))){
            const st=guardPadRead(api);
            heldGuard=heldGuard||padMaskHeld(st,gp);
            heldDodge=heldDodge||padMaskHeld(st,dp);
        }
    }catch(_){heldGuard=heldDodge=false;}
    guardPause.heldGuard=heldGuard;guardPause.heldDodge=heldDodge;
    const held=heldGuard||heldDodge;
    if(held!==guardPause.held){
        guardPause.held=held;
        if(held){
            // same stand-down the agent does when features are switched off
            try{if(inputPriority)inputPriority.data.add(40).writeU32(0);}catch(_){}
            setTimeout(()=>{if(guardPause.held){lastPriorityReceipt=null;threats.clear();}},0);
        }
        setTimeout(()=>{try{event('guard_pause',{held});}catch(_){}},0);
    }
    return held;
}
let activationTrace=null;
let avoidDirection=null;
let inputPriority=null,lastPriorityReceipt=null,priorityScan=null,ownedDefense=null;
let predictionScratch=null;
let spatialScratch=null,projectileScratch=null;
let throwPreparationScratch=null,throwNotifyClass=null;
const throwAnimationCache=new Map(),throwPreparationReceipts=new Map();
const threats=new Map();
const orderGetters=new Map();
const nativeVirtuals=new Map(),physicalSources=new Map(),sourceClasses=new Map(),defenseTickets=new Map();
let gameFrame=0,sourceScanIndex=0,sourceScanDone=false,queryScratch=null;
let pendingAudit=null,lastAudit=null;
let inputFrame=null,preparedGuard=null,pendingDodge=null;
let lastContact=null,lastNativeAvoidCheck=null,nativeAvoidCheckSerial=0;
const recentContacts=[],recentGameInputs=[],recentPriorityTransitions=[],recentPlayerActions=[];
// Current-build UEnum registration table; labels are diagnostic, never a policy.
const avoidTypeNames=['Duck','Jump','LeftSide','RightSide','Dodge','AllHitAvoid','DrunkenSouth','Count','None'];
const stats={binds:0,hit_candidates:0,input_requests:0,guard_requests:0,avoid_requests:0,queued_inputs:0,
    released_inputs:0,native_windows:0,guard_callbacks:0,avoid_activations:0,deflect_results:0,
    ordinary_guard_results:0,dismissed_hits:0,guard_preferred:0,avoid_fallback:0,guard_ineligible:0,
    request_rejected:0,manual_input_preserved:0,errors:0,parry_interrupts:0,native_deflect_decisions:0,health_damage_events:0,guard_window_rejected:0,
    prediction_ticks:0,predicted_attacks:0,early_avoid_requests:0,early_avoid_activated:0,
    prediction_last_ms:0,prediction_max_ms:0,prediction_over_4ms:0,
    preserved_deflect_windows:0,non_defense_impacts_ignored:0,
    sources_discovered:0,source_scan_max_ms:0,throwable_flights:0,throwable_candidates:0,native_incompatible:0,missing_native_avoid_windows:0,
    native_guard_unavailable_fallbacks:0,native_contact_guard_fallbacks:0,native_deflect_reused:0,
    native_avoid_predicate_checks:0,native_avoid_predicate_rejections:0,native_contact_dismissals:0,
    early_guard_requests:0,early_guard_windows:0,early_guard_unprocessed:0,
    support_guard_inputs:0,released_support_guard_inputs:0,native_protection_rechecks:0,pre_ability_ticks:0,
    native_cancel_requests:0,native_cancel_accepted:0,native_cancel_response_available:0,
    native_rush_requests:0,native_rush_cancelled_dodge:0,native_rush_response_available:0,
    priority_frames:0,priority_episodes:0,guard_handoff_intents:0,guard_handoff_requests:0,guard_handoff_accepted:0,
    native_hit_history_queries:0,native_consumed_threats:0,
    native_post_guard_avoid_requests:0,native_post_guard_avoid_accepted:0,
    native_recovery_requests:0,native_recovery_accepted:0,
    native_service_queries:0,native_service_exclusions:0,native_avoid_pending_duplicates:0,
    native_evasion_type_queries:0,native_dodge_requests:0,native_dodge_accepted:0,native_dodge_unaccepted:0,
    native_spatial_queries:0,native_spatial_exclusions:0,native_spatial_range_overrides:0,native_spatial_unknown:0,native_spatial_max_ms:0,
    native_free_flights:0,native_free_queries:0,native_free_candidates:0,native_free_unknown:0,native_free_max_ms:0,
    native_throw_intents:0,native_throw_intent_max_ms:0};
const dismissNames=['None','Deflect','ParryToAction','DefenseNotifyState','InvulnerabilityOrderService',
    'ParryToHitOrderService','TakedownOrGrab','StructureBrokenOnParry','DizzyOnParry','FocusValidated','Parry','Avoid','Dodge','Traversal'];
function event(kind,data={}){send({kind,...data});}
function eq(a,b){return a.equals(b);}
function vfn(object,offset,result,args){
    const address=object.readPointer().add(offset).readPointer(),key=address.toString()+':'+result+':'+args.join(',');
    let fn=nativeVirtuals.get(key);if(!fn){fn=new NativeFunction(address,result,args,{scheduling:'exclusive'});nativeVirtuals.set(key,fn);}return fn;
}
function identity(p){
    if(p.isNull()||(p.add(8).readU32()&0x18030))throw Error('Object unavailable');
    const k=p.add(0x10).readPointer();if(k.isNull())throw Error('Class unavailable');
    const index=p.add(0xc).readS32();if(index<0||index>=profile.objects.add(0x24).readS32())throw Error('Object index unavailable');
    const item=profile.objects.add(0x10).readPointer().add(Math.floor(index/65536)*8).readPointer().add(index%65536*24);
    if(!eq(item.readPointer(),p))throw Error('Object identity expired');
    return [k.toString(),p.add(0x18).readU64().toString(),index,item.add(0x10).readS32()].join(':');
}
function fname(i){
    const e=profile.names.add(0x10+(i>>>16)*8).readPointer().add((i&65535)*2),h=e.readU16(),n=h>>>6;
    if(n<1||n>160)throw Error('Invalid name');return h&1?e.add(2).readUtf16String(n):e.add(2).readUtf8String(n);
}
function isA(o,name){
    for(let k=o.add(0x10).readPointer(),i=0;i<32&&!k.isNull();i++,k=k.add(0x40).readPointer())
        if(fname(k.add(0x18).readU32())===name)return true;
    return false;
}
function weak(p){
    const i=p.readS32(),serial=p.add(4).readS32(),o=profile.objects;
    if(i<0||i>=o.add(0x24).readS32()||!serial)return NIL;
    const item=o.add(0x10).readPointer().add(Math.floor(i/65536)*8).readPointer().add((i%65536)*24);
    return item.add(0x10).readS32()===serial?item.readPointer():NIL;
}
function valid(b){
    try{return !!b&&identity(b.pawn)===b.pawnId&&identity(b.controller)===b.controllerId&&
        identity(b.defense)===b.defenseId&&identity(b.guard)===b.guardId&&identity(b.avoid)===b.avoidId&&
        eq(b.controller.add(0x2e0).readPointer(),b.pawn)&&eq(b.pawn.add(0x12a8).readPointer(),b.defense)&&
        eq(b.defense.add(0xb0).readPointer(),b.pawn)&&eq(b.pawn.add(0x12b0).readPointer(),b.asc)&&
        eq(b.asc.add(0x3f0).readPointer(),b.actorInfo)&&
        eq(b.controller.add(0x1318).readPointer(),b.detection)&&
        b.detection.add(0xf0).readPointer().equals(b.abilityArray)&&b.detection.add(0xf8).readS32()===b.abilityCount&&
        eq(weak(b.abilityArray.add(b.guardIndex*8)),b.guard)&&eq(weak(b.abilityArray.add(b.avoidIndex*8)),b.avoid)&&
        (b.rush.isNull()||identity(b.rush)===b.rushId&&eq(weak(b.abilityArray.add(b.rushIndex*8)),b.rush));
    }catch(_){return false;}
}
function resolve(){
    try{
        const world=profile.world.readPointer(),gi=world.add(0x180).readPointer(),players=gi.add(0x38);
        const count=players.add(8).readS32();if(count<1||count>8)throw Error('Waiting for local player');
        const controller=players.readPointer().readPointer().add(0x30).readPointer(),pawn=controller.add(0x2e0).readPointer();
        if(binding&&valid(binding)&&eq(binding.pawn,pawn))return;
        const defense=pawn.add(0x12a8).readPointer(),asc=pawn.add(0x12b0).readPointer();
        if(!isA(pawn,'FightingCharacter')||!isA(defense,'DefenseComponent'))throw Error('Waiting for fighting character');
        const detection=controller.add(0x1318).readPointer(),array=detection.add(0xf0).readPointer(),n=detection.add(0xf8).readS32();
        if(n<1||n>64)throw Error('Waiting for abilities');let guard=NIL,avoid=NIL,rush=NIL,guardIndex=-1,avoidIndex=-1,rushIndex=-1;
        const inputActions=new Set(),pendingInputs=new Set();
        for(let i=0;i<n;i++){const a=weak(array.add(i*8));if(a.isNull())continue;
            const ni=a.add(0x450).readS32();if(ni<0||ni>64)throw Error('Invalid native ability input list');
            const systemAbility=isA(a,'InGameMenuAbility')||isA(a,'DebugMenuAbility')||isA(a,'ReplayMenuAbility')||isA(a,'FlyModeAbility');
            for(let j=0;j<ni;j++){const action=a.add(0x448).readPointer().add(j*80).readU8();
                if(isCompetingInput(action))inputActions.add(action);
                if(!systemAbility&&action!==7&&action!==12&&action!==23)pendingInputs.add(action);}
            if(isA(a,'GuardAbility')){guard=a;guardIndex=i;}if(isA(a,'AvoidAbility')){avoid=a;avoidIndex=i;}
            if(isA(a,'RushAbility')){rush=a;rushIndex=i;}}
        if(guard.isNull()||avoid.isNull())throw Error('Waiting for Guard/Avoid ability');
        const b={controller,pawn,defense,asc,guard,avoid,rush,actorInfo:asc.add(0x3f0).readPointer(),
            detection,abilityArray:array,abilityCount:n,guardIndex,avoidIndex,rushIndex,rushId:rush.isNull()?null:identity(rush),
            available:vfn(pawn,0x988,'uint8',['pointer','uint8','uint8','uint8','uint8','pointer']),
            controllerId:identity(controller),pawnId:identity(pawn),defenseId:identity(defense),guardId:identity(guard),avoidId:identity(avoid),
            inputActions:[...new Set([...inputActions,...pendingInputs])],pendingInputs,
            priorityActions:[...new Set([6,7,8,9,10,14,160,...pendingInputs])]};
        if(b.actorInfo.isNull()||!valid(b))throw Error('Native ability binding unavailable');
        b.dodge=findNativeInputAbility(b,7);b.dodgeId=b.dodge.isNull()?null:identity(b.dodge);
        if(!b.dodge.isNull()&&!eq(b.dodge.readPointer().add(0x478).readPointer(),profile.dodgeProcess)){
            b.dodge=NIL;b.dodgeId=null;event('native_dodge_unavailable',{reason:'unrecognized_registered_processor'});}
        if(pendingDodge)finishPendingDodge('binding_changed');
        binding=b;ownedDefense=null;lastPriorityReceipt=null;threats.clear();defenseTickets.clear();
        throwAnimationCache.clear();throwPreparationReceipts.clear();
        recentContacts.length=0;recentGameInputs.length=0;recentPriorityTransitions.length=0;recentPlayerActions.length=0;
        configurePriorityInputs(b);
        lastContact=lastNativeAvoidCheck=null;if(activationTrace){activationTrace.data.add(8).writePointer(avoid);activationTrace.data.add(32).writePointer(b.dodge);}
        stats.binds++;lastError='';event('bound',{pawn:pawn.toString(),guard:guard.toString(),avoid:avoid.toString(),mode:'native-input'});
    }catch(e){binding=null;if(inputPriority)inputPriority.data.add(40).writeU32(0);lastError=String(e.message||e);}
}
function isCompetingInput(action){
    // Normal light/heavy/combo inputs keep native selection. DodgeAttack is an
    // alternate command from the Dodge input and shares its defensive priority.
    return action===7||action===8||action===14||action===160;
}
function configurePriorityInputs(b){
    if(!inputPriority)return;
    const d=inputPriority.data;d.add(40).writeU32(0);d.add(24).writePointer(b.controller);
    inputPriority.reservation=null;inputPriority.episode=null;inputPriority.criticalPending=false;inputPriority.reported.clear();
    d.add(48).writeByteArray(new Uint8Array(256));
    for(const action of b.inputActions)d.add(48+action).writeU8(1);
}
function installInputPriority(){
    // Only filter the input views returned to this player's ability detector.
    // The real InputStack, ticket expiry, key state and combat state are untouched.
    const scratch=Memory.alloc(32+256*88);
    const direction=Memory.alloc(32);
    const data=Memory.alloc(1336),code=new CModule(`
        typedef unsigned char (*Best)(void*, unsigned char, unsigned char*);
        typedef void (*List)(void*, void*);
        typedef void* (*Vector)(void*, void*, unsigned char, unsigned char);
        typedef struct {
            Best best; List list; Vector vector; void *controller; unsigned int *thread;
            volatile unsigned int enabled; volatile int entered;
            unsigned char blocked[256]; unsigned int counts[256]; void *stack;
        } Gate;
        extern Gate gate;
        typedef struct { void *controller; unsigned int thread,enabled; float x,y; unsigned int reads; } DodgeDirection;
        extern DodgeDirection dodge_direction;
        extern unsigned int current_thread(void);
        extern void *native_top(void*,void*);
        extern void native_free(void*);
        extern unsigned char clone_data[];
        typedef struct { unsigned char *data; int count; int capacity; } Actions;
        typedef struct { unsigned long long words[11]; } Ticket;
        static int remaining_top(void *controller, Actions *out) {
            if(!gate.enabled || gate.entered>1 || controller!=gate.controller || current_thread()!=*gate.thread || !gate.stack) return 0;
            unsigned char *stack=gate.stack,*items=*(unsigned char**)stack;
            int count=*(int*)(stack+8);
            if(!items || count<=0 || count>256 || !gate.blocked[items[(count-1)*88]]) return 0;
            // Private view of actual tickets; the original getter selects the
            // remaining native frame group. No real ticket or lifetime is changed.
            Ticket *tickets=(Ticket*)(clone_data+32); unsigned long long *copy=(unsigned long long*)clone_data; int kept=0;
            for(int i=0;i<4;i++) copy[i]=((unsigned long long*)stack)[i];
            for(int i=0;i<count;i++) if(!gate.blocked[items[i*88]]) tickets[kept++]=((Ticket*)items)[i];
            *(void**)copy=tickets;*(int*)((unsigned char*)copy+8)=kept;*(int*)((unsigned char*)copy+12)=kept;
            native_top(copy,out); return 1;
        }
        static int held(void *controller, unsigned char action) {
            return gate.enabled && controller==gate.controller &&
                current_thread()==*gate.thread && gate.blocked[action];
        }
        unsigned char best_input(void *controller, unsigned char action, unsigned char *just) {
            gate.entered++;
            unsigned char result=gate.best(controller,action,just);
            if(result && held(controller,action)) {
                result=0; if(just) *just=0; gate.counts[action]++;
            } else if(!result && !held(controller,action)) {
                Actions top={0};
                if(remaining_top(controller,&top)) {
                    for(int i=0;i<top.count;i++) if(top.data[i]==action) { result=1; break; }
                    if(top.data) native_free(top.data);
                }
            }
            gate.entered--; return result;
        }
        void best_inputs(void *controller, void *out) {
            gate.entered++; gate.list(controller,out);
            if(gate.enabled && controller==gate.controller && current_thread()==*gate.thread) {
                unsigned char *p=(unsigned char*)out;
                int count=*(int*)(p+216), capacity=*(int*)(p+220), kept=0, i;
                unsigned char *items=*(unsigned char**)(p+208);
                if(!items) items=p;
                if(count>=0 && count<=capacity && count<=512) {
                    for(i=0;i<count;i++) {
                        unsigned char a=items[i];
                        if(gate.blocked[a]) gate.counts[a]++; else items[kept++]=a;
                    }
                    *(int*)(p+216)=kept;
                    Actions top={0};
                    if(remaining_top(controller,&top)) {
                        // Native GetBestActions puts stack-top actions before
                        // its other context actions. Preserve this ordering.
                        for(int j=top.count-1;j>=0;j--) {
                            unsigned char action=top.data[j]; int found=0;
                            for(int k=0;k<kept;k++) if(items[k]==action) { found=1; break; }
                            if(!found && kept<capacity) {
                                for(int k=kept;k>0;k--) items[k]=items[k-1];
                                items[0]=action;kept++;
                            }
                        }
                        *(int*)(p+216)=kept;
                        if(top.data) native_free(top.data);
                    }
                }
            }
            gate.entered--;
        }
        void* vector_input(void *out, void *controller, unsigned char action, unsigned char raw) {
            gate.entered++;
            void *result=gate.vector(out,controller,action,raw);
            if(result && held(controller,action)) {
                float *v=(float*)result;
                if(v[0]!=0 || v[1]!=0) { v[0]=0; v[1]=0; gate.counts[action]++; }
            }
            if(result && dodge_direction.enabled && action==23 && controller==dodge_direction.controller && current_thread()==dodge_direction.thread){
                float *v=(float*)result;v[0]=dodge_direction.x;v[1]=dodge_direction.y;dodge_direction.reads++;
            }
            gate.entered--; return result;
        }
    `,{gate:data,dodge_direction:direction,current_thread:Process.getModuleByName('kernel32.dll').getExportByName('GetCurrentThreadId'),
        native_top:profile.actionsOnTop,native_free:profile.free,clone_data:scratch});
    inputPriority={data,code,scratch,direction,installed:[],episode:null,reported:new Set(),totals:new Map()};
    data.add(32).writePointer(profile.thread);
    for(const [name,symbol,offset]of [['bestAction','best_input',0],['bestActions','best_inputs',8],['actionVector','vector_input',16]]){
        const original=Interceptor.replaceFast(profile[name],code[symbol]);data.add(offset).writePointer(original);
        inputPriority.installed.push(name);
    }
    if(binding)configurePriorityInputs(binding);Interceptor.flush();
}
function hasSupportedIncoming(deflect,avoid,canGuard,canAvoid,seconds){
    // Native source/target/type qualification precedes the eventual input time.
    return (deflect&&canGuard||avoid&&canAvoid)&&Number.isFinite(seconds)&&seconds>=0;
}
function noteNativeIncoming(b,state,source,attacker,box,matrix,seconds,canGuard,gauge,canAvoid=!!(matrix&1),canDodge=false,mirror=0){
    if(wanted.grabOnly&&!unguardable(matrix)){canAvoid=false;canDodge=false;}
    if(pendingDodge?.state===state)pendingDodge.threat_current=canAvoid;
    if(!priorityScan||!hasSupportedIncoming(wanted.deflect,wanted.avoid,canGuard,canAvoid,seconds))return;
    const p=priorityScan.priority;
    const preparation=source==='native_throw_order',previousPreparation=p?.source==='native_throw_order';
    // Preparation has an order lifetime, not a hit ETA. It must not outrank an
    // actual timed hit merely because its animation is nearly finished.
    if(!p||previousPreparation&&!preparation||previousPreparation===preparation&&seconds<p.delay_seconds){priorityScan.priority={source,attacker:attacker.toString(),row:fname(box.add(0x28).readU32()),
        key:source+':'+attacker+':'+state.box+':'+(state.order??''),delay_seconds:seconds,priority_scope:'dodge_only',matrix,
        native_qualified:true,pawn_id:b.pawnId,guard_supported:canGuard,avoid_supported:canAvoid,
        signed_delay_seconds:state.signed_delay_seconds??seconds,native_duration_seconds:state.native_duration_seconds??null,
        active_hitbox:!!state.active_hitbox,defense_action:state.issued?state.action:
            selectDefense(wanted.deflect,wanted.avoid,canGuard,canAvoid,gauge?.pressure_percent??0,
                settings.structure_threshold,settings.structure_threshold_enabled!==false)};
        // Refresh the direction of an input still being gathered by the native
        // Dodge processor if a different, earlier qualified hit becomes current.
        // Copy only native query results; never retain a borrowed hitbox pointer.
        if(pendingDodge&&wanted.avoid&&canDodge&&source!=='native_throw_order'&&evasionInputTimeReached(b,seconds,7)){
            const db=b.defense.add(0x128).readPointer();
            const allowed=[0,1,2,3].filter(cardinal=>native.avoidDBDismiss(db,4,cardinal,box,mirror));
            if(allowed.length){priorityScan.priority.pending_dodge_direction={attacker:attacker.toString(),attacker_id:identity(attacker),
                native_allowed_directions:allowed,row:priorityScan.priority.row};pendingDodge.threat_current=true;}
        }
    }
}
function shouldDeferDefenseInput(action,selected){
    return selected===9&&action===10||selected===10&&(action===6||action===9)||selected===7&&(action===6||action===9||action===10);
}
function setPriorityDefenseAction(action){
    if(!inputPriority)return;
    for(const id of [6,9,10])inputPriority.data.add(48+id).writeU8(shouldDeferDefenseInput(id,action)?1:0);
}
function canReserveDodge(incoming,pawnId,deflect,avoid){
    return !!(incoming?.native_qualified&&incoming.pawn_id===pawnId&&
        hasSupportedIncoming(deflect,avoid,incoming.guard_supported,incoming.avoid_supported,incoming.delay_seconds));
}
function isPriorityInputBlocked(action,stage,defenseAction,criticalInput=false){
    if(stage==='native_incoming_dodge_reservation')return action===7||action===160;
    if(stage==='native_dodge_input_pending')return action!==7&&(criticalInput||isCompetingInput(action)||shouldDeferDefenseInput(action,7));
    return !!stage&&(isCompetingInput(action)||shouldDeferDefenseInput(action,defenseAction));
}
function ownedResponseMatches(owner,current){
    if(!owner||!current.enabled||owner.pawn_id!==current.pawn_id||owner.ability_id!==current.ability_id)return false;
    if(owner.action===9)return current.guard_type===2&&owner.order_id===current.guard_order;
    return (owner.action===10||owner.action===7)&&current.avoid_active&&current.avoid_order_running===true&&
        owner.order_id===current.avoid_start&&owner.ending_order===current.avoid_end;
}
function nativeAvoidOrderRunning(b,ability=b.avoid){
    const orders=b.pawn.add(0x870).readPointer();if(orders.isNull())return false;
    const start=ability.add(0x4f4).readU8(),end=ability.add(0x4f5).readU8();
    // This build's GetOrderByID only implements modes 0,1,2,4,5. Enum value 3
    // exists but this overload always returns null for it (verified live).
    // RunningOrPending=2 follows actual execution; cancellation is respected
    // when the engine removes that order, not by an unsupported lookup mode.
    return !!(start&&native.orderRunning(orders,start,2)||end&&end!==start&&native.orderRunning(orders,end,2));
}
function adoptNativeDefense(s){
    const b=s.b,r=s.request;
    if(!r.queued||!valid(b))return;
    if(s.action===9){
        if(r.guard_before===2||r.guard_after!==2||b.defense.add(0x2a3).readU8()!==2)return;
        const order=b.guard.add(0xb44).readU8();
        ownedDefense={action:9,pawn_id:b.pawnId,ability_id:b.guardId,order_id:order,
            key:'native_guard:'+b.pawnId+':'+order,stage:'native_deflect_window'};
        if(pendingDodge)finishPendingDodge('native_deflect_window_established');
    }else if(s.action===10&&r.activation_result===true&&b.avoid.add(0x390).readU8()!==0){
        const start=b.avoid.add(0x4f4).readU8(),end=b.avoid.add(0x4f5).readU8();
        ownedDefense={action:10,pawn_id:b.pawnId,ability_id:b.avoidId,order_id:start,ending_order:end,
            key:'native_avoid:'+b.pawnId+':'+start+':'+end,stage:'native_avoid_order'};
    }
    r.owned_response=ownedDefense;
}
function nativeInputProtection(){
    const b=binding;if(!valid(b))return null;
    if(pendingDodge&&wanted.avoid&&pendingDodge.b===b&&pendingDodge.request.queued)
        return {action:7,key:pendingDodge.priorityKey,stage:'native_dodge_input_pending',pawn_id:b.pawnId};
    const pending=preparedGuard;
    if(inputFrame&&pending&&pending.b===b&&wanted.deflect&&pending.request.queued&&
        pending.request.best_action&&!pending.request.native_processed)
        return {action:9,key:pending.priorityKey,stage:'native_input_frame',pawn_id:b.pawnId};
    const o=ownedDefense;if(!o)return null;
    const ability=o.action===7?b.dodge:b.avoid;
    if(ability.isNull()||o.action===7&&identity(ability)!==b.dodgeId){ownedDefense=null;return null;}
    const current={enabled:o.action===9?wanted.deflect:wanted.avoid,pawn_id:b.pawnId,
        ability_id:o.action===9?b.guardId:o.action===7?b.dodgeId:b.avoidId,guard_type:b.defense.add(0x2a3).readU8(),
        guard_order:b.guard.add(0xb44).readU8(),avoid_active:ability.add(0x390).readU8()!==0,
        avoid_start:ability.add(0x4f4).readU8(),avoid_end:ability.add(0x4f5).readU8(),
        avoid_order_running:o.action!==9&&nativeAvoidOrderRunning(b,ability)};
    if(!ownedResponseMatches(o,current)){ownedDefense=null;return null;}
    return o;
}
function publishInputPriority(incoming){
    if(!inputPriority)return;
    lastPriorityReceipt=incoming;
    const protection=nativeInputProtection();
    const reservation=valid(binding)&&canReserveDodge(incoming,binding.pawnId,wanted.deflect,wanted.avoid)?
        {action:0,key:'dodge_reservation:'+incoming.key,stage:'native_incoming_dodge_reservation',
            pawn_id:binding.pawnId,source:'native_qualified_incoming',defense_action:0,incoming}:null;
    const p=protection?{...protection,source:'native_owned_response',defense_action:protection.action,
        incoming:incoming??null}:reservation;
    const old=inputPriority.reservation;
    if((old?.key??null)!==(p?.key??null)||!!old?.active_hitbox!==!!p?.active_hitbox||old?.defense_action!==p?.defense_action){
        const receipt={time_ms:Date.now(),active:!!p,previous:old??null,current:p??null};
        if(p&&!old&&binding)try{receipt.player_action=playerActionState(binding);receipt.native_input_state=guardInputState(binding);}
        catch(e){receipt.observation_error=String(e);}
        recentPriorityTransitions.push(receipt);if(recentPriorityTransitions.length>24)recentPriorityTransitions.shift();
        observe('native_input_priority',receipt);
    }
    inputPriority.reservation=p;
    if(inputFrame)inputFrame.priority=p;
    inputPriority.data.add(40).writeU32(p?1:0);
    const criticalPending=p?.stage==='native_dodge_input_pending'&&pendingDodge?.threat_current!==false;
    inputPriority.criticalPending=criticalPending;
    for(const action of binding?.priorityActions??[6,7,8,9,10,14,160])inputPriority.data.add(48+action).writeU8(
        isPriorityInputBlocked(action,p?.stage,p?.defense_action??0,criticalPending&&binding.pendingInputs.has(action))?1:0);
    const pad=p?native.getPad(binding.controller):NIL;
    inputPriority.data.add(1328).writePointer(pad.isNull()?NIL:pad.add(0x710));
    if(!p){inputPriority.episode=null;inputPriority.reported.clear();return;}
    stats.priority_frames++;
    if(inputPriority.episode!==p.key){inputPriority.episode=p.key;inputPriority.reported.clear();stats.priority_episodes++;}
}
function finishInputPriority(){
    if(!inputPriority)return;
    const g=inputPriority;
    if(!inputFrame?.priority||!binding)return;
    for(const action of [...binding.inputActions,6,9,10]){const count=g.data.add(304+4*action).readU32(),previous=g.totals.get(action)??0;
        g.totals.set(action,count);
        if(count>previous&&!g.reported.has(action)){g.reported.add(action);
            observe('native_input_deferred',{...inputFrame.priority,action,read_count:count,
                real_input_stack_unchanged:true,native_expiry_unchanged:true});}}
}
function inputPrioritySnapshot(){
    if(!inputPriority)return null;
    const counts={};for(const action of [...(binding?.inputActions??[]),6,9,10]){const count=inputPriority.data.add(304+4*action).readU32();if(count)counts[action]=count;}
    return {policy:'native_incoming_dodge_then_owned_response',light_heavy_inputs_preserved:!inputPriority.criticalPending,
        light_heavy_policy:'preserved_except_pending_native_dodge_handoff',dodge_attack_deferred_with_dodge:true,
        active:inputPriority.data.add(40).readU32()!==0,owner:inputPriority.reservation??null,deferred_reads:counts,last_threat:lastPriorityReceipt,
        recent_transitions:recentPriorityTransitions.slice(-6)};
}
function withPriorityAction(action,callback){
    if(!inputPriority)return callback();
    // A native cancel used by automatic defense can see its own input. Every
    // unrelated manual action remains deferred even inside nested native calls.
    const mask=inputPriority.data.add(48+action),before=mask.readU8();mask.writeU8(0);
    try{return callback();}finally{mask.writeU8(before);}
}
const playerActionNames=['None','FreeMove','LockMove','RushMove','Dodge','Grab','Attack','Hit','Inventory','Equipment',
    'Options','SpecialAbility','Parried','Dead','Cancel','ItemUse','FlyMode','Down','Cinematic','StoreResource',
    'Takedown','BeingTakendown','Guard','Teleport','PushFromGrab','Fall','ThrowObject','PushObject','PickUpObject',
    'DropObject','Reaction','IdleExit','Traversal','PrepFocus','SynchronizedAttackInstigator','SynchronizedAttackVictim',
    'ParrySuccess','ParryFromDown','TraversalCinematic','DeflectSB','Avoid','AttackEnv','FightingStateRecovery','OpeningDoor','PlayAnim'];
function playerActionState(b){
    const asm=native.getASM(b.actorInfo),count=asm.add(0xa8).readS32();
    if(count<0||count>32)throw Error('Invalid native action stack');
    const array=asm.add(0xa0).readPointer(),stack=[];
    for(let i=0;i<count;i++){const action=array.add(i*8).readPointer(),type=action.add(0x18).readS32();
        stack.push({type,name:playerActionNames[type]??'Unknown'});}
    return {stack,current:stack.length?stack[stack.length-1]:{type:0,name:'None'}};
}
function gameThread(){return Process.getCurrentThreadId()===profile.thread.readU32();}
function describeHit(request){
    // Diagnostic identity only. These names never decide whether to guard/avoid.
    const box=request.add(0x110),row=native.getRow(box,1),attacker=weak(request.add(0xe4));
    return {request:request.toString(),attacker:attacker.toString(),attacker_weak:request.add(0xe4).readU64().toString(),item:weak(request.add(0xec)).toString(),
        row:fname(box.add(0x28).readU32()),hit_id:request.add(0x408).readU8(),
        damage_id:request.add(0x3c8).readU8(),attack_order_id:request.add(0x3c9).readU8(),
        can_be_defended:request.add(0x409).readU8()!==0,matrix:row.add(0x234).readU32(),
        parriable:row.add(0x1b2).readU8()!==0,hit_type:row.add(0x154).readU8(),attack_power:row.add(0x1a8).readU8()};
}
function readImpact(impact){
    return {guard:impact.add(0x1e).readU8(),structure_cost:impact.add(0x24).readFloat(),
        health_damage:impact.add(4).readFloat(),guard_break:impact.add(8).readU8()!==0};
}
function health(b){
    try{const c=b.pawn.add(0x1350).readPointer();
        if(c.isNull()||!eq(c.add(0xb0).readPointer(),b.pawn))return null;
        return {current:c.add(0x138).readFloat(),ghost:c.add(0x198).readFloat(),down:c.add(0x19c).readU8()!==0};
    }catch(_){return null;}
}
function updateStructure(b){
    const maximum=native.maxStructure(b.defense),remaining=b.defense.add(0x160).readFloat();
    if(!Number.isFinite(maximum)||maximum<=0||!Number.isFinite(remaining))return null;
    b.gauge={remaining,maximum,pressure_percent:Math.max(0,Math.min(100,(1-remaining/maximum)*100))};
    const mode=preferredMode(b.gauge.pressure_percent);
    b.mode=mode;
    if(mode!==lastMode){lastMode=mode;event('defense_mode',{mode,pressure_percent:b.gauge.pressure_percent,threshold:settings.structure_threshold});}
    return b.gauge;
}
function preferredMode(pressure){
    return !wanted.deflect&&!wanted.avoid?'off':wanted.avoidAll&&(!wanted.deflect||
        settings.structure_threshold_enabled!==false&&pressure>=settings.structure_threshold)?'avoid':'deflect';
}
function selectDefense(deflect,avoid,canDeflect,canAvoid,pressure,threshold,thresholdEnabled=true){
    if(avoid&&canAvoid&&(!deflect||!canDeflect||thresholdEnabled&&pressure>=threshold))return 10;
    return deflect&&canDeflect?9:0;
}
function nativeEvasionTypes(b,attacker,box,mirror,matrix){
    const result={normal:false,dodge:false,types:[]};
    if(!wanted.avoid||!(matrix&1)||attacker.isNull())return result;
    if(wanted.grabOnly&&!unguardable(matrix))return result;
    const db=b.defense.add(0x128).readPointer();if(db.isNull())return result;
    // Query the original per-type directional/attack predicate. Never promote
    // AllHitAvoid or a special Drunken ability to a normal player input.
    for(let type=0;type<=4;type++)if(native.avoidTypeMatches(db,b.pawn,attacker,type,box,mirror))result.types.push(type);
    result.normal=result.types.some(type=>type<4);
    result.dodge=!b.dodge.isNull()&&result.types.includes(4);
    stats.native_evasion_type_queries++;return result;
}
function evasionAction(types,state){
    // Keep native stationary Avoid when it is allowed and available. Lateral
    // notify types alone do not justify replacing it with a movement Dodge:
    // that different action can lock out the next defense and reject its direction.
    if(types.normal&&(state?.stationary_avoid_available??state?.avoid_available))return 10;
    if(types.dodge&&state?.dodge_available)return 7;
    return types.normal?10:types.dodge?7:0;
}
function evasionState(state,types){
    const action=evasionAction(types,state);
    const stationary=state.stationary_avoid_available??state.avoid_available;
    return {...state,stationary_avoid_available:stationary,native_evasion_action:action,
        avoid_available:action===7?!!state.dodge_available:action===10&&!!stationary};
}
function evasionInputTimeReached(b,seconds,action){
    // A physical mapping's stack lifetime is not the ability's activation lead.
    // Dodge's original processor gathers its direction after logical input;
    // InputCondition may be absent in the current mapping stack. Use the same
    // bounded native-threat lead, then let normal enqueue/availability and the
    // original cross-frame processor own expiry, gathering and activation.
    return inputTimeReached(seconds);
}
function observe(kind,data){event(kind,{sequence:++observationSequence,time_ms:Date.now(),...data});}
function actionAvailable(b,action){return b.available(b.pawn,action,0,13,0,NIL)!==0;}
function guardInputState(b){
    // Exact read-only predicates used by UGuardAbility::ProcessForPlayer.
    const available=action=>actionAvailable(b,action);
    return {ignored_parry:native.ignoredInput(b.guard,9)!==0,ignored_guard:native.ignoredInput(b.guard,6)!==0,
        guard_available:available(6),parry_available:available(9),guard_interrupt:available(15),
        parry_interrupt:available(180),guard_interrupt_no_parry:available(183),
        avoid_available:available(10),dodge_available:available(7),native_guard_type:b.defense.add(0x2a3).readU8(),
        move_interrupt:available(14),rush_available:available(8),parry_from_down:available(122),pushback_cancel:available(165),
        defense_success:b.guard.add(0xb46).readU8()!==0,duration:b.guard.add(0xb40).readFloat(),
        owning_order:b.guard.add(0xb44).readU8(),forced_guard_order:b.guard.add(0xb45).readU8()!==0};
}
function guardClearlyUnavailable(state){
    // A one-way impossibility check from original ProcessForPlayer predicates.
    // False does NOT promise activation; the original ability still decides.
    // Its deferred previous-defense handling and existing window are preserved.
    return state.native_guard_type!==2&&!state.defense_success&&
        !state.guard_available&&!state.parry_available&&!state.guard_interrupt&&
        !state.parry_interrupt&&!state.guard_interrupt_no_parry;
}
function responseChoice(canDeflect,canAvoid,pressure,inputState){
    const both=wanted.deflect&&wanted.avoidAll;
    const guardBlocked=!!(both&&canDeflect&&inputState&&guardClearlyUnavailable(inputState));
    // Finding a window only selects a candidate. Native dismissal qualification
    // and the real contact component must also accept it before reusing it.
    const avoidBlocked=!!(both&&canAvoid&&inputState&&!inputState.avoid_available&&!inputState.avoid_window_qualified);
    const action=selectDefense(wanted.deflect,wanted.avoid,canDeflect&&!guardBlocked,
        canAvoid&&!avoidBlocked,pressure,settings.structure_threshold,settings.structure_threshold_enabled!==false);
    return {action,fallback:guardBlocked&&action===10,avoid_unavailable_fallback:avoidBlocked&&action===9};
}
function predictionResponseChoice(canDeflect,canAvoid,pressure,inputState){
    // An active native Deflect is already a response, even when the ability
    // correctly refuses a second Parry input. Reuse it only if the original
    // window contains the predicted impact time and its order remains live.
    if(wanted.deflect&&canDeflect&&inputState?.native_guard_type===2&&inputState.deflect_covers_incoming===true)
        return {action:9,fallback:false,avoid_unavailable_fallback:false,native_parry_unavailable_handoff:false,reuse_native_deflect:true};
    // Guard and GuardInterruptNoParry may only maintain ordinary block. A
    // Deflect window that will not cover the hit is not a fresh Parry request.
    // While there is still animation lead time, use the available native Avoid
    // when no new Parry/ParryInterrupt or native success continuation is allowed.
    const freshParry=!!(inputState?.parry_available||inputState?.parry_interrupt||inputState?.defense_success);
    const handoff=!!(wanted.deflect&&wanted.avoidAll&&canDeflect&&canAvoid&&inputState?.avoid_available&&!freshParry);
    const choice=responseChoice(canDeflect&&!handoff,canAvoid,pressure,inputState);
    return {...choice,fallback:choice.fallback||handoff&&choice.action===10,native_parry_unavailable_handoff:handoff&&choice.action===10};
}
function dispatchablePredictionChoice(choice,canIssueParry,canAvoid,inputState){
    // A selected Parry is only a plan until the original Guard processor can
    // read this input in the current detector pass. If that pass is unavailable,
    // use the other enabled original response while its native input is legal.
    if(choice.action!==9||choice.reuse_native_deflect||canIssueParry)return choice;
    if(wanted.avoid&&canAvoid&&inputState?.avoid_available)
        return {...choice,action:10,fallback:true,native_parry_dispatch_handoff:true};
    return {...choice,action:0};
}
function nativeDeflectCoversIncoming(b,seconds,state){
    if(!wanted.deflect||state?.native_guard_type!==2||!state.owning_order||
        !Number.isFinite(state.duration)||state.duration<0||!Number.isFinite(seconds)||seconds<0)return false;
    const orders=b.pawn.add(0x870).readPointer();if(orders.isNull())return false;
    if(!native.orderRunning(orders,state.owning_order,2)||native.orderPendingCancel(orders.add(0x248),state.owning_order,0))return false;
    const db=native.guardDB(b.defense);if(db.isNull())return false;
    // UGuardAbility::ProcessForPlayer tests this FFloatRange against its guard
    // duration in animation frames. Preserve native float rounding and use the
    // original Contains predicate, including its open/closed bounds.
    const frame=Math.fround(Math.fround(state.duration+seconds)*59.999996185302734);
    return Number.isFinite(frame)&&native.rangeContains(db.add(0xaec),frame)!==0;
}
function qualify(b,hit,request,row){
    if(request.add(0x409).readU8()!==1)return 'not_defendable';
    if((row.add(0x234).readU32()&2)===0)return 'native_matrix';
    const hc=b.pawn.add(0x1328).readPointer();if(hc.isNull()||!eq(hc.add(0xb0).readPointer(),b.pawn))return 'component_unavailable';
    if(b.defense.add(0x2a1).readU8()===0){const attacker=weak(request.add(0xe4)),targeted=eq(native.getTarget(b.pawn),attacker)?1:0;
        if(native.fromBack(hc,targeted,request.add(0x110),request.add(0x3e4).readU8(),hit.add(0x1c)))return 'native_direction';}
    return 'qualified';
}
function hasTicket(stack,action){
    const n=stack.add(8).readS32();if(n<0||n>256)throw Error('Invalid input stack');const array=stack.readPointer();
    for(let i=0;i<n;i++)if(array.add(i*88).readU8()===action)return true;return false;
}
function release(s){
    // One native input-processing frame; no OS input handling occurs within it.
    // Never consume a pre-existing player's Guard or Parry ticket.
    if(s.owned){native.consume(s.stack,s.action,0);s.owned=false;stats.released_inputs++;}
    if(s.ownedGuard){native.consume(s.stack,6,0);s.ownedGuard=false;stats.released_support_guard_inputs++;}
    // Normal ability update handles release. Do not cancel orders or remove delegates.
}
function enqueueAction(s,action){
    const existed=hasTicket(s.stack,action),owned=action===6?s.ownedGuard:s.owned;
    const reset=Memory.alloc(16),consume=Memory.alloc(16);
    try{
        native.handleAction(s.stack,0,s.b.controller,action,209,reset,consume);
        // Refreshing our own pending input keeps ownership. A manual refresh
        // already transferred it back in the input hook and remains unowned.
        const added=(!existed||owned)&&hasTicket(s.stack,action);
        if(action===6)s.ownedGuard=added;else s.owned=added;
        const nr=reset.add(8).readS32(),nc=consume.add(8).readS32();
        if(nr<0||nr>256||nc<0||nc>256)throw Error('Invalid input outputs');
        for(let i=0;i<nr;i++){const c=reset.readPointer().add(i*8).readPointer();
            new NativeFunction(c.readPointer().add(0x28).readPointer(),'void',['pointer'],{scheduling:'exclusive'})(c);}
        if(nc)native.consumeMany(s.stack,consume,0);
        return {action,reset_conditions:nr,consumed_actions:nc,queued:hasTicket(s.stack,action)};
    }finally{for(const a of [reset,consume]){const p=a.readPointer();if(!p.isNull())native.free(p);}}
}
function avoidState(b){
    const n=b.avoid.add(0x570).readS32(),array=b.avoid.add(0x568).readPointer();
    let animation=null;
    if(n>0&&n<64){const p=array.add((n-1)*8).readPointer();if(!p.isNull())animation=fname(p.add(0x18).readU32());}
    return {active:b.avoid.add(0x390).readU8()!==0,starting_order:b.avoid.add(0x4f4).readU8(),ending_order:b.avoid.add(0x4f5).readU8(),
        animation_history:n,last_animation:animation,
        normal_windows:b.defense.add(0x310).readS32(),pending_windows:b.defense.add(0x320).readS32(),
        detection_interrupted:b.controller.add(0x1318).readPointer().add(0xe8).readU8()!==0,
        guard:b.defense.add(0x2a3).readU8()};
}
function objectLabel(p){
    if(p.isNull())return null;
    const result={pointer:p.toString(),path:[]};
    for(let q=p,i=0;i<5&&!q.isNull();i++,q=q.add(0x20).readPointer())result.path.push(fname(q.add(0x18).readU32()));
    return result;
}
function avoidWindowInfo(p){
    const count=p.add(8).readS32();if(count<0||count>16)throw Error('Invalid avoid type array');
    const array=p.readPointer(),types=[];
    for(let i=0;i<count;i++){const type=array.add(i).readU8();types.push({type,name:avoidTypeNames[type]??'Unknown'});}
    return {types,notify:objectLabel(weak(p.add(0x10))),order_id:p.add(0x18).readU8(),movement_direction:p.add(0x58).readU8()};
}
function currentAvoidWindows(b){
    const count=b.defense.add(0x310).readS32();if(count<0||count>64)throw Error('Invalid avoid windows');
    const array=b.defense.add(0x308).readPointer(),windows=[];
    for(let i=0;i<Math.min(count,8);i++)windows.push(avoidWindowInfo(array.add(i*96)));
    return {count,windows};
}
function queryAvoidWindow(b,attacker,box,mirror){
    // Same original queries as FilterHit, with caller-owned output storage.
    // Neither query starts an ability or changes the collision result.
    const scratch=queryScratch.avoid;
    scratch.writePointer(NIL);scratch.add(8).writeU8(5);scratch.add(12).writeS32(-1);
    const type=native.activeAvoid(b.defense,attacker,box,mirror,scratch,scratch.add(8),scratch.add(12));
    const property=scratch.readPointer(),direction=scratch.add(8).readU8(),index=scratch.add(12).readS32();
    const candidate=type<7&&!property.isNull();
    return {candidate,type,type_name:avoidTypeNames[type]??'Unknown',window_index:index,movement_direction:direction,
        dismissal_allowed:candidate&&native.avoidDismisses(b.defense,type,attacker,box,mirror,direction)!==0};
}
function recordContact(ticket){
    const b=ticket.b;if(!valid(b))return;
    const result=ticket.result,component=weak(ticket.hit.add(0x74)),box=ticket.request.add(0x110);
    const nativeCheck=lastNativeAvoidCheck&&lastNativeAvoidCheck.serial>ticket.check_serial&&lastNativeAvoidCheck.box===box.toString()?lastNativeAvoidCheck:null;
    const contact={time_ms:Date.now(),hit:describeHit(ticket.request),component:objectLabel(component),
        avoid_component:eq(component,b.pawn.add(0x1340).readPointer()),
        player_order_type:result.readU8(),player_order_id:result.add(1).readU8(),
        resolved_avoid_type:result.add(2).readU8(),dismissed:result.add(3).readU8()!==0,
        window_query:ticket.window_query??null,native_avoid_check:nativeCheck,
        native_input_state:ticket.input_state??null};
    if(contact.dismissed)stats.native_contact_dismissals++;
    lastContact=contact;
    // Bounded receipt buffer. Repeated component checks replace their receipt.
    const key=defenseIdentity(ticket.request)+':'+component+':'+contact.player_order_id+':'+contact.dismissed;
    const previous=recentContacts.findIndex(c=>c.key===key);
    if(previous>=0)recentContacts.splice(previous,1);
    recentContacts.push({key,...contact});if(recentContacts.length>8)recentContacts.shift();
}
function installActivationReceipt(){
    // Caller-owned trace memory only. Native proxy preserves arguments and return.
    // JS Interceptor callbacks are suppressed for native calls nested in a callback.
    const data=Memory.alloc(64);
    const code=new CModule(`
        typedef unsigned char (*Original)(void*, float, void*, unsigned int);
        typedef struct { Original original; void *target; volatile int entered; unsigned int calls; unsigned int result;
            void *dodge; unsigned int dodge_calls; unsigned int dodge_result; float dodge_direction[3]; } Trace;
        extern Trace trace_data;
        unsigned char traced(void *ability, float dt, void *info, unsigned int spec) {
            trace_data.entered++;
            if(ability==trace_data.dodge){
                float *direction=(float*)((unsigned char*)ability+0x578);
                for(int i=0;i<3;i++)trace_data.dodge_direction[i]=direction[i];
            }
            unsigned char result=trace_data.original(ability,dt,info,spec);
            if(ability==trace_data.target){trace_data.calls++;trace_data.result=result;}
            if(ability==trace_data.dodge){trace_data.dodge_calls++;trace_data.dodge_result=result;}
            trace_data.entered--;
            return result;
        }`,{trace_data:data});
    const original=Interceptor.replaceFast(profile.tryActivate,code.traced);
    data.writePointer(original);
    if(binding){data.add(8).writePointer(binding.avoid);data.add(32).writePointer(binding.dodge);}
    activationTrace={data,code};Interceptor.flush();
}
function submit(s){
    const input=()=>withPriorityAction(s.action,()=>s.action===9?withPriorityAction(6,()=>submitNative(s)):submitNative(s));
    // HandleAction builds the original ability payload before activation. The
    // selected logical direction must cover that native input-processing step.
    try{return s.action===10&&s.avoidInput?withNativeAvoidInput(s.b,s.avoidInput.vector,input):input();}
    finally{if(inputPriority&&gameThread())publishInputPriority(priorityScan?.priority??lastPriorityReceipt);}
}
function submitNative(s){
    const b=s.b,pad=native.getPad(b.controller);if(pad.isNull())throw Error('Input pad unavailable');s.stack=pad.add(0x710);
    if(s.action===9&&b.defense.add(0x2a3).readU8()===2){
        stats.preserved_deflect_windows++;s.request.reason='existing_native_deflect_window';s.request.guard_after=2;return;
    }
    if(s.action===10&&!actionAvailable(b,10)){
        stats.request_rejected++;s.request.native_available=false;s.request.reason='native_avoid_unavailable';return;
    }
    const existing=hasTicket(s.stack,s.action),best=native.bestAction(b.controller,s.action,NIL)!==0;
    if(existing||best){stats.manual_input_preserved++;s.request.reused_player_input=true;}
    // A pre-existing defensive ticket must not skip the automatic request path.
    // If newer competing input buried it, send the same ordinary native action
    // again. HandleAction owns recency/expiry; cleanup never owns that old ticket.
    const needsInput=s.action===10||!best;
    if(needsInput){stats.input_requests++;stats[s.action===9?'guard_requests':'avoid_requests']++;}
    {
        if(s.deferToNativeFrame&&!hasTicket(s.stack,6)&&!native.bestAction(b.controller,6,NIL)){
            s.request.guard_input=enqueueAction(s,6);if(s.ownedGuard)stats.support_guard_inputs++;
        }
        const queued=needsInput?enqueueAction(s,s.action):{reset_conditions:0,consumed_actions:0};
        s.request.reset_conditions=queued.reset_conditions;s.request.consumed_actions=queued.consumed_actions;
        s.request.queued=hasTicket(s.stack,s.action)||best;if(needsInput&&s.request.queued)stats.queued_inputs++;
        s.request.best_action=native.bestAction(b.controller,s.action,NIL)!==0;
        if(s.deferToNativeFrame)return; // Original detector invokes GuardAbility normally.
        if(s.action===10){submitAvoid(s);return;}
        const ability=s.action===9?b.guard:b.avoid;
        if(s.action===9)try{s.request.native_input_before=guardInputState(b);}catch(e){s.request.diagnostic_error=String(e);}
        s.request.activated=(s.action===9?native.guardProcess:native.abilityProcess)(ability,0,b.actorInfo,ability.add(0x338).readU32())!==0;
        s.request.guard_after=b.defense.add(0x2a3).readU8();s.request.native_delegate=b.guard.add(0xb28).readU64().toString();
        if(s.action===9&&s.request.guard_after!==2){
            stats.guard_window_rejected++;
            try{s.request.native_input_after=guardInputState(b);}catch(e){s.request.diagnostic_error=String(e);}
            s.request.window_rejection=s.request.native_input_before?.ignored_parry?'native_input_ignored':
                s.request.native_input_before?.parry_available===false?'native_parry_unavailable':'native_window_not_opened';
        }
        if(s.action===9&&s.request.guard_after===2){stats.native_windows++;adoptNativeDefense(s);}
        if(!s.request.queued||!s.request.best_action){stats.request_rejected++;s.request.reason='native_input_not_selected';}
    }
}
function submitAvoid(s){
    const b=s.b,ability=b.avoid;
    s.request.request_path='InputStack + original Avoid ProcessForPlayer';
    s.request.native_available=actionAvailable(b,10);
    s.request.can_activate=native.canActivate(ability,ability.add(0x338).readU32(),b.actorInfo,NIL,NIL,NIL)!==0;
    if(!s.request.native_available||!s.request.can_activate){stats.request_rejected++;s.request.reason='native_avoid_unavailable';return;}
    const detection=b.controller.add(0x1318).readPointer();
    if(!eq(weak(detection.add(0xf0).readPointer()),ability))throw Error('Native avoid entry is not bound to this ability');
    let attacker=s.attacker??weak(s.hitRequest.add(0xe4));
    if(!attacker.isNull()&&!isA(attacker,'FightingCharacter'))attacker=NIL;
    s.request.avoid_before=avoidState(b);
    activationTrace.data.add(8).writePointer(ability);
    const before=activationTrace.data.add(20).readU32();
    const box=s.hitbox??s.hitRequest.add(0x110),mirror=s.mirror??s.hitRequest.add(0x3e4).readU8();
    const row=native.getRow(box,1),types=row.isNull()?{types:[]}:nativeEvasionTypes(b,attacker,box,mirror,row.add(0x234).readU32());
    const direction=s.avoidInput&&types.types.includes(s.avoidInput.type)?s.avoidInput:selectNativeAvoidInput(b,types);
    s.request.native_direction_input=direction;
    if(!direction){stats.request_rejected++;s.request.reason='native_matching_direction_unavailable';return;}
    const reads=avoidDirection.data.add(32).readU32();
    // Query the actual payload created by this ordinary input. A preview with
    // a null payload cannot prove the animation selected at real activation.
    const payloadSelection=nativeAvoidPayloadSelection(b,types);
    s.request.native_payload_selection=payloadSelection;
    if(!payloadSelection.supported){stats.request_rejected++;s.request.reason='native_payload_direction_not_qualified';return;}
    // Use the manual processor, including native input eligibility. Do not
    // populate the separate automatic-Avoid information or override window.
    s.request.processor_result=withNativeAvoidInput(b,direction.vector,()=>native.abilityProcess(
        ability,0,b.actorInfo,ability.add(0x338).readU32())!==0);
    s.request.native_direction_reads=avoidDirection.data.add(32).readU32()-reads;
    const observed=activationTrace.data.add(20).readU32()!==before;
    s.request.activation_result=observed?activationTrace.data.add(24).readU32()!==0:null;
    s.request.activated=s.request.activation_result;
    s.request.native_direction_applied=s.request.native_direction_reads>0;
    s.request.avoid_after=avoidState(b);
    adoptNativeDefense(s);
    const avoidType=Memory.alloc(1);
    s.request.matching_window=native.findAvoid(b.defense,attacker,box,mirror,avoidType)!==0;
    s.request.avoid_type=avoidType.readU8();
}
function installAvoidDirectionInput(){
    // Supply an ordinary logical stick direction only to this automatic Avoid
    // invocation. InputPad, movement state, orders and defense results stay native.
    const data=Memory.alloc(40);
    const code=new CModule(`
        typedef void* (*Original)(void*,void*,void*);
        typedef struct { Original original; void* target; unsigned int thread; unsigned int enabled;
            float x; float y; unsigned int reads; volatile int entered; } Direction;
        extern Direction direction_data;
        extern unsigned int current_thread(void);
        void* supplied(void* ability,void* out,void* info){
            direction_data.entered++;
            void* result=direction_data.original(ability,out,info);
            if(direction_data.enabled&&ability==direction_data.target&&current_thread()==direction_data.thread){
                ((float*)out)[0]=direction_data.x;((float*)out)[1]=direction_data.y;direction_data.reads++;
            }
            direction_data.entered--;return result;
        }`,{direction_data:data,current_thread:Process.getModuleByName('kernel32.dll').getExportByName('GetCurrentThreadId')});
    data.writePointer(Interceptor.replaceFast(profile.abilityActionVector,code.supplied));
    avoidDirection={data,code};Interceptor.flush();
}
function withNativeAvoidInput(b,vector,body){
    if(!avoidDirection||!gameThread()||!valid(b))throw Error('Native Avoid direction scope unavailable');
    const data=avoidDirection.data,saved=data.add(8).readByteArray(24);
    data.add(8).writePointer(b.avoid);data.add(16).writeU32(Process.getCurrentThreadId());
    data.add(24).writeFloat(vector[0]);data.add(28).writeFloat(vector[1]);data.add(20).writeU32(1);
    try{return body();}finally{data.add(20).writeU32(0);data.add(8).writeByteArray(saved);}
}
function nativeAvoidPayloadSelection(b,types){
    const payload=b.avoid.add(0x498).readPointer(),eventData=Memory.alloc(176);
    eventData.add(0x28).writePointer(profile.gameplayContextVtable);eventData.add(0xac).writeS32(1);
    const array=Memory.alloc(16),mirror=Memory.alloc(1),type=Memory.alloc(1);type.writeU8(255);
    try{
        native.avoidAnimations(b.avoid,b.actorInfo,eventData,payload,array,mirror,type);
        const count=array.add(8).readS32();if(count<0||count>64)throw Error('Invalid payload animation list');
        const windows=[];for(let i=0;i<count;i++)windows.push(nativeAvoidAnimationWindows(b,array.readPointer().add(i*24),mirror.readU8()));
        return {payload:payload.toString(),ui_type:type.readU8(),windows,
            supported:count>0&&windows.every(w=>w?.types.some(t=>types.types.includes(t)))};
    }finally{const p=array.readPointer();if(!p.isNull())native.free(p);}
}
function nativeAvoidInputCandidates(current){
    // These are controller inputs, not a hand-written attack/type mapping.
    const candidates=[];
    for(const vector of [current,[-1,0],[1,0],[0,-1],[0,1]]){
        if(!Array.isArray(vector)||vector.length!==2||!vector.every(Number.isFinite)||vector.every(v=>v===0))continue;
        if(!candidates.some(v=>v[0]===vector[0]&&v[1]===vector[1]))candidates.push(vector);
    }
    return candidates;
}
function nativeAvoidAnimationWindows(b,container,selectorMirror){
    const animation=container.readPointer();
    if(animation.isNull()||!isA(animation,'AnimSequence'))return null;
    const events=animation.add(0x80).readPointer(),count=animation.add(0x88).readS32();
    if(count<0||count>1024)throw Error('Invalid original Avoid notify list');
    // AvoidAbility::Activate copies FAnimContainer, then XORs the selector's
    // mirror bit. NotifyValueChange applies the original per-type mirror helper.
    const mirrored=!!container.add(8).readU8()!==!!selectorMirror,types=new Set();
    for(let i=0;i<count;i++){
        const notify=events.add(i*184+0x50).readPointer();
        if(notify.isNull()||!isA(notify,'AvoidWindowNotifyState')||
            !vfn(notify,0x278,'uint8',['pointer','pointer'])(notify,b.pawn))continue;
        const array=notify.add(0x48).readPointer(),n=notify.add(0x50).readS32();
        if(n<0||n>16)throw Error('Invalid original Avoid window types');
        for(let j=0;j<n;j++){
            const type=native.mirrorAvoidType(array.add(j).readU8(),mirrored?1:0);
            if(type>=0&&type<4)types.add(type);
        }
    }
    return {animation:fname(animation.add(0x18).readU32()),mirrored,types:[...types]};
}
function nativeDodgeDirectionCandidates(current){
    const q=Math.SQRT1_2;
    return [...nativeAvoidInputCandidates(current),[-q,-q],[-q,q],[q,-q],[q,q]];
}
function selectNativeDodgeInput(b,c){
    const db=b.defense.add(0x128).readPointer(),camera=weak(b.dodge.add(0x5a0));
    const playerRoot=b.pawn.add(0x190).readPointer(),attackerRoot=c.attacker.add(0x190).readPointer();
    if(db.isNull()||camera.isNull()||playerRoot.isNull()||attackerRoot.isNull())return null;
    if(!native.directionMath){
        const f=native.directionFunction(),owner=f.add(0x20).readPointer(),target=owner.add(0x118).readPointer();
        if(f.add(0xb6).readU16()!==36||f.add(0xb8).readU16()!==24||target.isNull())throw Error('Native direction math ABI changed');
        native.directionMath={f,target,process:vfn(target,0x220,'void',['pointer','pointer','pointer'])};
    }
    const math=native.directionMath,params=Memory.alloc(36),value=Memory.alloc(8),world=Memory.alloc(12);
    Memory.copy(params,playerRoot.add(0x1e0),12);Memory.copy(params.add(12),attackerRoot.add(0x1e0),12);
    math.process(math.target,math.f,params);
    native.actionVector(value,b.controller,23,0);
    const original=[value.readFloat(),value.add(4).readFloat()],attempts=[];
    // Only transforms a proposed stick input. No projectile trajectory or
    // collision is predicted here; the native DB decides allowed directions.
    const north=db.add(0xd8).readFloat(),south=db.add(0xdc).readFloat();
    if(!Number.isFinite(north)||!Number.isFinite(south))return null;
    const allowed=c.native_allowed_directions??[0,1,2,3].filter(cardinal=>native.avoidDBDismiss(db,4,cardinal,c.box,c.mirror));
    const parameterCardinal=b.dodge.add(0x594).readU8()?native.movementCardinal(params.add(24),b.dodge.add(0x578),north,south):null;
    for(const vector of nativeDodgeDirectionCandidates(original)){
        value.writeFloat(vector[0]);value.add(4).writeFloat(vector[1]);
        native.cameraInputVector(camera,world,value.readU64());
        const cardinal=native.movementCardinal(params.add(24),world,north,south);
        const accepted=allowed.includes(cardinal);
        attempts.push({vector,cardinal,accepted});
        if(accepted)return {vector,cardinal,original_vector:original,native_allowed_directions:allowed,
            native_parameter_cardinal:parameterCardinal,native_parameter_allowed:parameterCardinal===null?null:allowed.includes(parameterCardinal),attempts};
    }
    return null;
}
function beginNativeDodgeInput(s){
    const d=inputPriority.direction,saved=d.readByteArray(24);
    d.writePointer(s.b.controller);d.add(8).writeU32(Process.getCurrentThreadId());
    d.add(16).writeFloat(s.direction.vector[0]);d.add(20).writeFloat(s.direction.vector[1]);d.add(12).writeU32(1);
    return saved;
}
function endNativeDodgeInput(saved){
    if(!saved||!inputPriority)return;
    const d=inputPriority.direction;d.add(12).writeU32(0);d.writeByteArray(saved);
}
function deliverNativeDodgeInput(s){
    // A new automatic command is a new logical input even if a player's older
    // Dodge ticket is already stack-top. Let the original input event discard
    // previously gathered parameters; never write the ability's cached fields.
    const pad=native.getPad(s.b.controller);
    if(pad.isNull()||!eq(pad.add(0x710),s.stack)){s.owned=false;return false;}
    const queued=withPriorityAction(7,()=>enqueueAction(s,7).queued);
    stats.input_requests++;if(queued)stats.queued_inputs++;
    if(queued&&(s.ability.add(0x574).readU8()||s.ability.add(0x588).readU8()||s.ability.add(0x594).readU8())){
        native.notifyStacked(pad,7);
        s.request.native_input_event_refreshed=true;
    }
    s.request.native_input_parameters_reset=!s.ability.add(0x574).readU8()&&!s.ability.add(0x588).readU8()&&!s.ability.add(0x594).readU8();
    return queued;
}
function selectNativeAvoidInput(b,types){
    if(!avoidDirection||!types.types.some(t=>t>=0&&t<4))return null;
    const value=Memory.alloc(8);native.abilityActionVector(b.avoid,value,b.actorInfo);
    const original=[value.readFloat(),value.add(4).readFloat()],attempts=[];
    // Same empty event context as the original untriggered ability activation.
    const eventData=Memory.alloc(176);eventData.add(0x28).writePointer(profile.gameplayContextVtable);
    eventData.add(0xac).writeS32(1);
    for(const vector of nativeAvoidInputCandidates(original)){
        const array=Memory.alloc(16),mirror=Memory.alloc(1),type=Memory.alloc(1);type.writeU8(255);
        const before=avoidDirection.data.add(32).readU32();
        try{
            withNativeAvoidInput(b,vector,()=>native.avoidAnimations(b.avoid,b.actorInfo,eventData,NIL,array,mirror,type));
            const count=array.add(8).readS32();if(count<0||count>64)throw Error('Invalid original Avoid animation list');
            const uiType=type.readU8(),reads=avoidDirection.data.add(32).readU32()-before,windows=[];
            for(let i=0;i<count;i++)windows.push(nativeAvoidAnimationWindows(b,array.readPointer().add(i*24),mirror.readU8()));
            const supported=windows.map(w=>w?.types.filter(t=>types.types.includes(t))??[]);
            // _outUIAvoidType labels the UI. Actual notify arrays may contain
            // multiple defense types. Every original animation choice must fit.
            attempts.push({vector,ui_type:uiType,animations:count,input_reads:reads,windows});
            if(count>0&&reads>0&&supported.every(list=>list.length>0))
                return {vector,type:supported[0][0],ui_type:uiType,original_vector:original,native_allowed_types:types.types,attempts};
        }finally{const p=array.readPointer();if(!p.isNull())native.free(p);}
    }
    return null;
}
function sourceKind(object){
    const cls=object.add(0x10).readPointer(),key=cls.toString();
    if(sourceClasses.has(key))return sourceClasses.get(key);
    const kind=isA(object,'ThrowableActor')?'throwable':null;
    sourceClasses.set(key,kind);return kind;
}
function trackSource(p,kind){
    if(p.isNull()||(p.add(8).readU32()&0x18030))return;
    const key=p.toString(),id=identity(p),old=physicalSources.get(key);
    if(!old||old.id!==id){physicalSources.set(key,{p,id,kind});stats.sources_discovered++;}
}
function markNativeFlight(p){
    trackSource(p,'throwable');const entry=physicalSources.get(p.toString());
    if(entry){entry.flight=(entry.flight??0)+1;entry.motion_frame=-1;entry.motion_result=null;entry.motion_receipts=new Set();}
}
function scanSources(){
    // Bounded discovery; no full UObject walk or asset scan in a combat callback.
    const objects=profile.objects,count=objects.add(0x24).readS32();
    if(count<0||count>2000000)throw Error('Invalid object count');
    if(sourceScanIndex>=count){sourceScanDone=true;return;}
    const chunks=objects.add(0x10).readPointer(),end=Math.min(count,sourceScanIndex+512);
    for(;sourceScanIndex<end;sourceScanIndex++){
        const i=sourceScanIndex,item=chunks.add(Math.floor(i/65536)*8).readPointer().add(i%65536*24),p=item.readPointer();
        if(p.isNull()||(p.add(8).readU32()&0x18030))continue;
        const kind=sourceKind(p);if(kind)trackSource(p,kind);
    }
}
function compatible(b,box,attacker,target){
    const request=queryScratch.request,ignored=queryScratch.ignored;
    native.requestCtor(request,attacker,target,box);
    try{return native.compatible(box,b.pawn.add(0x1328).readPointer(),request,ignored)!==0;}
    finally{native.requestDtor(request);}
}
function predictiveGuard(b,box,row,attacker,mirror,point){
    if(!(row.add(0x234).readU32()&2))return false;
    return b.defense.add(0x2a1).readU8()!==0||!native.fromBack(b.pawn.add(0x1328).readPointer(),
        eq(native.getTarget(b.pawn),attacker)?1:0,box,mirror,point);
}
function excludesNativeMiss(inRange,detection){
    // A range hint alone already caused a recorded long-weapon miss. It is
    // never a veto: the attack's own supported native hit detector must agree.
    return inRange===false&&detection?.known===true&&detection.hits_player===false;
}
function nativeSpatialQualification(b,attacker,attack,iface,order,box,mirror,state,inRange){
    if(inRange)return {known:false,reason:'native_range_accepts'};
    if(state.spatial_frame===gameFrame&&state.spatial_box===box.toString())return state.spatial_result;
    const started=Date.now();let result={known:false,reason:'native_detector_not_supported'};
    try{
        if(!eq(iface,order.add(0x1b0))||!eq(iface.readPointer().add(24).readPointer(),profile.orderNext)||
            !eq(weak(order.add(0x494)),attack)||!eq(weak(order.add(0xa38)),attacker))return result;
        const db=box.add(0x40).readPointer();if(db.isNull())return result;
        const detector=db.readPointer().add(0x288).readPointer();
        // Skeletal-chain/custom/service providers have different inputs. Their
        // missing query is unknown, never evidence that the player is safe.
        if(!eq(detector,profile.shapeDetect)&&!eq(detector,profile.lineDetect))return result;
        const lo=box.add(0x30),hi=box.add(0x38),first=lo.add(4).readFloat(),last=hi.add(4).readFloat();
        if(lo.readU8()>1||hi.readU8()>1||!Number.isFinite(first)||!Number.isFinite(last)||first<0||last<first)return result;
        const params=order.add(0x1c0);if(weak(params.add(0x24)).isNull())return result;
        const fromRatio=native.ratioFromFrame(params,first),toRatio=native.ratioFromFrame(params,last);
        if(!Number.isFinite(fromRatio)||!Number.isFinite(toRatio)||fromRatio<0||toRatio>1||toRatio<fromRatio)return result;
        const q=spatialScratch;
        // Original OrderAttack supplies world-space bone/socket transforms.
        // Original DetectHit supplies shapes, scale, channels and physics tests.
        // No trainer position projection, collision shape or distance is created.
        q.from.writeByteArray(new Uint8Array(48));q.to.writeByteArray(new Uint8Array(48));
        native.hitTransform(order,box,q.from,fromRatio,1);native.hitTransform(order,box,q.to,toRatio,1);
        for(const t of [q.from,q.to]){
            const values=[];for(let i=0;i<12;i++)values.push(t.add(i*4).readFloat());
            if(values.some(v=>!Number.isFinite(v))||values.slice(0,4).every(v=>v===0))return {known:false,reason:'native_transform_unavailable'};
        }
        native.requestCtor(q.request,attacker,b.pawn,box);
        native.collisionQueryCtor(q.query,0,q.stat,0,attacker);
        try{
            q.request.add(0x3e4).writeU8(mirror); // Caller-owned request only.
            stats.native_spatial_queries++;
            vfn(db,0x288,'void',['pointer','pointer','pointer','pointer','pointer','pointer','float','float','uint8','pointer'])(
                db,attacker,q.request,q.query,q.from,q.to,0,0,0,q.hits);
            const count=q.hits.add(8).readS32();if(count<0||count>4096)throw Error('Invalid native spatial hits');
            const array=q.hits.readPointer();let player=false;
            for(let i=0;i<count;i++)if(eq(weak(array.add(i*140+0x6c)),b.pawn)){player=true;break;}
            result={known:true,hits_player:player,native_hits:count,source:'original_order_transform_and_hit_detector',
                detection:db.toString(),frame_range:[first,last],ratio_range:[fromRatio,toRatio]};
            if(player)stats.native_spatial_range_overrides++;
        }finally{
            native.requestDtor(q.request);
            for(const p of [q.hits.readPointer(),q.query.add(64).readPointer(),q.query.add(96).readPointer()])if(!p.isNull())native.free(p);
            q.hits.writePointer(NIL);q.hits.add(8).writeU64(0);
        }
        return result;
    }catch(e){result={known:false,reason:'native_spatial_query_unavailable',error:String(e)};return result;}
    finally{
        state.spatial_frame=gameFrame;state.spatial_box=box.toString();state.spatial_result=result;
        stats.native_spatial_max_ms=Math.max(stats.native_spatial_max_ms,Date.now()-started);
        if(!result.known)stats.native_spatial_unknown++;
        const signature=JSON.stringify([result.known,result.hits_player,result.reason]);
        if(signature!==state.spatial_signature){state.spatial_signature=signature;
            const excluded=excludesNativeMiss(inRange,result);if(excluded)stats.native_spatial_exclusions++;
            observe('native_spatial_qualification',{attacker:attacker.toString(),row:fname(box.add(0x28).readU32()),
                order_id:order.add(0x38).readU8(),native_in_range:inRange,excluded,...result});}
    }
}
function orderTimeScale(order,attack){
    const context=queryScratch.influence;
    // A caller-owned query context, not a fabricated AI component. This native
    // getter reads only type, order id and target attack-component weak handle.
    const type=vfn(order,0x28,'uint8',['pointer'])(order);
    context.writeU8(type===0?0:4);context.add(2).writeU8(order.add(0x38).readU8());
    native.assignWeak(context.add(0x28),attack);
    return native.orderTimeScale(context);
}
function throwableWindow(throwable){
    const context=queryScratch.influence;
    context.writeU8(1);native.assignWeak(context.add(4),throwable);
    if(!native.strikeWindow(context,queryScratch.delay,queryScratch.end))return null;
    return {start:queryScratch.delay.readFloat(),end:queryScratch.end.readFloat()};
}
function nativeProjectileLookahead(b){
    // Use the actual registered Dodge input buffer as the observation horizon.
    // This does not change input lifetime or when Parry/Avoid is submitted.
    const pad=native.getPad(b.controller);if(pad.isNull())return null;
    const count=pad.add(0x708).readS32();if(count<1||count>64)return null;
    const layer=pad.add(0x700).readPointer().readPointer();if(layer.isNull())return null;
    const n=layer.add(0x28).readS32();if(n<=7||n>256)return null;
    const condition=layer.add(0x20).readPointer().add(7*8).readPointer();if(condition.isNull())return null;
    const time=vfn(condition,0x48,'float',['pointer','uint8'])(condition,7);
    return Number.isFinite(time)&&time>0?time:null;
}
function isNativeFreeFlight(state,targetIsPlayer){
    return state===5||state===7||state===6&&!targetIsPlayer;
}
function nativeLinearMotionSupported(gravity,flags,rotation){
    // Unknown curved/homing/rotating motion needs its own original predictor.
    // Do not approximate those trajectories with a straight cast.
    return gravity===0&&(flags&0x20)!==0&&(flags&0x81)===0&&rotation===0;
}
function nativeProjectileTickEnabled(component){
    // ActivateThrowHitBox uses SetComponentTickEnabled, independently of bIsActive.
    // Use the matching original virtual query for the movement and hit component.
    return !component.isNull()&&vfn(component,0x378,'uint8',['pointer'])(component)!==0;
}
function nativeTargetedProjectileTime(b,p){
    const state=p.add(0x778).readU8();
    // ThrowInternal can retain its original target and choose FreeThrow outside
    // the guided-throw range. The original time getter supports both states.
    if((state!==5&&state!==6)||!eq(weak(p.add(0x3b4)),b.pawn)||eq(weak(p.add(0x348)),b.pawn))return null;
    const movement=p.add(0x4f8).readPointer(),hc=p.add(0x518).readPointer();
    if(movement.isNull()||hc.isNull()||!eq(movement.add(0xb0).readPointer(),p)||!eq(hc.add(0xb0).readPointer(),p)||
        !nativeProjectileTickEnabled(movement)||!nativeProjectileTickEnabled(hc))return null;
    const seconds=native.throwableTime(p);
    return Number.isFinite(seconds)&&seconds>=0&&seconds<=1e6?seconds:null;
}
function projectileQualification(entry,reason,details={}){
    if(!entry.motion_receipts)entry.motion_receipts=new Set();
    if(entry.motion_receipts.has(reason))return;
    entry.motion_receipts.add(reason);
    observe('native_projectile_qualification',{projectile:entry.p.toString(),flight:entry.flight??0,reason,...details});
}
function nativeFreeProjectileThreat(b,entry){
    if(entry.motion_frame===gameFrame)return entry.motion_result;
    const p=entry.p,started=Date.now();let result=null;
    try{
        const state=p.add(0x778).readU8(),target=weak(p.add(0x3b4));
        if(!isNativeFreeFlight(state,eq(target,b.pawn)))return null;
        const movement=p.add(0x4f8).readPointer(),hc=p.add(0x518).readPointer();
        if(movement.isNull()||hc.isNull()||!eq(movement.add(0xb0).readPointer(),p)||!eq(hc.add(0xb0).readPointer(),p)){
            projectileQualification(entry,'component_owner_unavailable');return null;
        }
        const movementTick=nativeProjectileTickEnabled(movement),hitboxTick=nativeProjectileTickEnabled(hc);
        if(!movementTick||!hitboxTick){
            projectileQualification(entry,'native_tick_disabled',{movement_tick:movementTick,hitbox_tick:hitboxTick,
                movement_active:!!(movement.add(0x92).readU8()&1),hitbox_active:!!(hc.add(0x92).readU8()&1)});return null;
        }
        const flags=movement.add(0x108).readU8(),gravity=movement.add(0x11c).readFloat(),rotation=movement.add(0x208).readFloat();
        const db=hc.add(0x290).readPointer();if(db.isNull()){projectileQualification(entry,'hit_data_uninitialized');return null;}
        const detector=db.readPointer().add(0x288).readPointer();
        if(!isA(movement,'ThrowableObjMovementComponent')||!nativeLinearMotionSupported(gravity,flags,rotation)||
            !eq(movement.readPointer().add(0x5b0).readPointer(),profile.projectileDelta)||
            !eq(movement.readPointer().add(0x560).readPointer(),profile.projectileVelocity)||
            !eq(hc.readPointer().add(0x558).readPointer(),profile.hitboxTransform)||
            !eq(detector,profile.shapeDetect)&&!eq(detector,profile.lineDetect)){
            stats.native_free_unknown++;projectileQualification(entry,'unsupported_native_motion',{
                gravity,flags,rotation,delta_handler:movement.readPointer().add(0x5b0).readPointer().sub(main.base).toString(),
                detector:detector.sub(main.base).toString()});return null;
        }
        const character=weak(hc.add(0x530)),attacker=character.isNull()?p:character;
        if(eq(attacker,b.pawn)||eq(weak(p.add(0x348)),b.pawn)){projectileQualification(entry,'player_owned');return null;}
        if(nativeCollisionQueryIgnores(hc.add(0x538),b.pawn.add(0xc).readU32())){
            projectileQualification(entry,'native_player_ignored');return null;
        }
        const horizon=nativeProjectileLookahead(b);if(horizon===null){projectileQualification(entry,'native_input_horizon_unavailable');return null;}
        const q=projectileScratch,box=hc.add(0x250),mirror=hc.add(0x5fd).readU8();
        native.projectileDelta(movement,q.delta,movement.add(0xd4),horizon);
        const delta=[0,4,8].map(o=>q.delta.add(o).readFloat());
        if(delta.some(v=>!Number.isFinite(v))||delta.every(v=>v===0)){projectileQualification(entry,'no_native_motion');return null;}
        native.hitboxTransform(hc,q.current);
        // Same DB offset and transform composition as original CheckHit.
        native.rotatorQuat(db.add(0x4c),q.offset);Memory.copy(q.offset.add(16),db.add(0x40),12);
        for(const o of [32,36,40])q.offset.add(o).writeFloat(1);
        native.multiplyTransform(q.from,q.current,q.offset);Memory.copy(q.to,q.from,48);
        // Apply the native movement result in private query storage only.
        for(let i=0;i<3;i++)q.to.add(16+i*4).writeFloat(q.from.add(16+i*4).readFloat()+delta[i]);
        native.requestCtor(q.request,attacker,target,box);
        native.collisionQueryCopy(q.query,hc.add(0x538));
        try{
            native.assignWeak(q.request.add(0xec),p);q.request.add(0x3e4).writeU8(mirror);
            q.request.add(0x3c9).writeU8(hc.add(0x5fc).readU8());
            if(!native.compatible(q.request.add(0x110),b.pawn.add(0x1328).readPointer(),q.request,q.ignored)){
                projectileQualification(entry,'native_incompatible');return null;
            }
            stats.native_free_queries++;
            vfn(db,0x288,'void',['pointer','pointer','pointer','pointer','pointer','pointer','float','float','uint8','pointer'])(
                db,p,q.request,q.query,q.from,q.to,0,0,0,q.hits);
            const count=q.hits.add(8).readS32();if(count<0||count>4096)throw Error('Invalid native projectile hits');
            const array=q.hits.readPointer();let fraction=null,blocker=null;
            for(let i=0;i<count;i++){
                const hit=array.add(i*140),t=hit.add(8).readFloat(); // FHitResult.Time; +4 is FaceIndex.
                if(!Number.isFinite(t)||t<0||t>1)continue;
                if(eq(weak(hit.add(0x6c)),b.pawn)){if(fraction===null||t<fraction)fraction=t;}
                else if((hit.readU8()&1)&&(blocker===null||t<blocker))blocker=t;
            }
            if(fraction!==null&&(blocker===null||fraction<=blocker)){
                result={seconds:fraction*horizon,box,mirror,attacker,source:'native_free_projectile',horizon,
                    native_hit_fraction:fraction,native_hits:count,flight:entry.flight??0};
                stats.native_free_candidates++;
            }
            projectileQualification(entry,result?'native_player_hit':'native_no_player_hit',{
                movement_tick:movementTick,hitbox_tick:hitboxTick,hitbox_active:!!(hc.add(0x92).readU8()&1),
                horizon,native_hits:count,player_fraction:fraction,blocking_fraction:blocker,
                delay_seconds:result?.seconds??null});
        }finally{
            native.requestDtor(q.request);
            for(const data of [q.hits.readPointer(),q.query.add(64).readPointer(),q.query.add(96).readPointer()])if(!data.isNull())native.free(data);
            q.hits.writePointer(NIL);q.hits.add(8).writeU64(0);
        }
        return result;
    }catch(e){stats.native_free_unknown++;
        if(!entry.motion_error){entry.motion_error=true;observe('native_free_projectile_query_error',{projectile:p.toString(),error:String(e)});}
        return null;
    }finally{
        entry.motion_frame=gameFrame;entry.motion_result=result;
        stats.native_free_max_ms=Math.max(stats.native_free_max_ms,Date.now()-started);
    }
}
function inputTimeReached(seconds){return Number.isFinite(seconds)&&seconds>=0&&seconds<=INPUT_LEAD_SECONDS;}
function parryInputTimeReached(seconds,window){
    if(!window||!Number.isFinite(window.lower)||!Number.isFinite(window.upper)||
        !Number.isFinite(window.input_buffer)||window.input_buffer<=0)return false;
    // The original buffer and Parry window are the legal scheduling interval.
    // Waiting for its midpoint can miss an earlier native Hit reaction even
    // though the original processor could already accept the input.
    const lower=Math.max(0,window.lower),upper=Math.min(window.upper,window.input_buffer);
    // Preserve a positive native lower bound even when this attack's existing
    // threat lead is shorter; otherwise that original window becomes unreachable.
    const inputLead=lower>INPUT_LEAD_SECONDS?upper:Math.min(upper,INPUT_LEAD_SECONDS);
    return upper>lower&&Number.isFinite(seconds)&&seconds>=lower&&seconds<=inputLead&&seconds<upper&&seconds<window.upper;
}
function nativeHitTiming(delay,duration,scale){
    if(!Number.isFinite(delay)||!Number.isFinite(duration)||duration<0||!Number.isFinite(scale)||scale<=0)return null;
    // GetNextHitBox(includeActive=true) returns startFrame-currentFrame.
    // Negative delay means an active hit, not a completed attack. Its original
    // duration bounds that phase; no grace timer or invented hit window is used.
    if(delay<0&&delay+duration<=0)return null;
    return {seconds:Math.max(0,delay*scale),signed_delay_seconds:delay*scale,
        native_duration_seconds:duration*scale,active_hitbox:delay<=0};
}
function nextNativeThreat(attack,iface,order){
    function read(includeActive){
        const q=predictionScratch;q.add(4).writeFloat(NaN);q.add(8).writeFloat(NaN);
        // The original query retains freeze/order-service timing and conditions.
        const box=vfn(iface,24,'pointer',['pointer','uint8','pointer','pointer'])(iface,includeActive,q.add(4),q.add(8));
        if(box.isNull())return null;
        const timing=nativeHitTiming(q.add(4).readFloat(),q.add(8).readFloat(),orderTimeScale(order,attack));
        if(!timing)return null;
        return {box,mirror:vfn(order,264,'uint8',['pointer'])(order),...timing,
            hit_history:nativeThreatHistory(attack,iface,order,box,timing)};
    }
    const first=read(1);
    if(!first?.hit_history?.already_hit_target)return first;
    // A completed active box must not hide the next future box returned by the
    // same original interface. Do not fabricate a successor when none is exposed.
    const next=read(0);
    if(next&&!eq(next.box,first.box)&&!next.hit_history?.already_hit_target)
        return {...next,processed_predecessor:first.hit_history};
    return first;
}
function nativeHitboxIndex(offset,count){
    return Number.isInteger(offset)&&Number.isInteger(count)&&count>0&&count<=255&&
        offset>=0&&offset<count*664&&offset%664===0?offset/664:-1;
}
function nativeCollisionQueryIgnores(query,actorIndex){
    // Exact IgnoreActors array and UObject ID comparison used by the original
    // UAttackComponent::HandleHitRequest. Both inline and heap forms are native.
    const count=query.add(0x68).readS32(),capacity=query.add(0x6c).readS32();
    const heap=query.add(0x60).readPointer();
    if(count<0||count>4096||capacity<count||(heap.isNull()&&count>4))throw Error('Invalid native ignored actors');
    const items=heap.isNull()?query.add(0x50):heap;
    for(let i=0;i<count;i++)if(items.add(i*4).readU32()===actorIndex)return true;
    return false;
}
function nativeServiceThreatHistory(attack,order,box,timing){
    // GetNextHitBoxFromOrderServices can return the FHitBox embedded in the
    // actual cached FHitRequest. Only this verified instance layout is read.
    if(!profile.hitServiceVtable)return null;
    const service=box.sub(0x230);
    try{
        if(!eq(service.readPointer(),profile.hitServiceVtable)||!eq(service.add(0x30).readPointer(),order)||
            !eq(weak(service.add(0x40)),attack.add(0xb0).readPointer())||service.add(0x110).readU8()!==1)return null;
        const dataOwner=service.add(0x80).readPointer();if(dataOwner.isNull())return null;
        const data=dataOwner.add(0x10).readPointer();if(data.isNull()||!isA(data,'HitOrderService'))return null;
        const request=service.add(0x120),instigator=weak(request.add(0xe4)),target=weak(request.add(0x104));
        const running=service.add(0x64).readU8()!==0;
        // Persistent services reset their query in OnPersistentInstanceStarted.
        // Never apply a previous activation's ignored list to an upcoming one.
        const queryCurrent=running&&timing?.active_hitbox===true;
        const ignored=queryCurrent&&nativeCollisionQueryIgnores(service.add(0x578),binding.pawn.add(0xc).readU32());
        const explicitIgnoreTarget=data.add(0x2c3).readU8()!==0&&eq(target,binding.pawn);
        const selfInstigator=eq(instigator,binding.pawn); // Native service always ignores its actual instigator.
        stats.native_service_queries++;
        return {source:'native_hit_order_service',service:service.toString(),data:fname(data.add(0x18).readU32()),
            native_running:running,query_current:queryCurrent,query_ignores_player:!!ignored,
            explicit_ignore_target:explicitIgnoreTarget,actual_instigator:instigator.toString(),actual_target:target.toString(),
            damage_id:request.add(0x3c8).readU8(),already_hit_target:!!(ignored||explicitIgnoreTarget||selfInstigator),
            exclusion_reason:ignored?'native_collision_query_ignores_player':explicitIgnoreTarget?'native_service_ignores_target':
                selfInstigator?'native_service_player_is_instigator':null};
    }catch(_){return null;} // Other native providers retain their existing path.
}
function nativeThreatHistory(attack,iface,order,box,timing){
    // Layout applies only to the verified original OrderAttack implementation.
    // Unknown order classes keep their existing native discovery path.
    if(!eq(iface,order.add(0x1b0))||!eq(iface.readPointer().add(24).readPointer(),profile.orderNext))
        return nativeServiceThreatHistory(attack,order,box,timing);
    if(!eq(weak(order.add(0x494)),attack))return null;
    const boxes=order.add(0xac8).readPointer(),count=order.add(0xad0).readS32();
    if(boxes.isNull()||count<1||count>255||box.compare(boxes)<0||box.compare(boxes.add(count*664))>=0)return null;
    const index=nativeHitboxIndex(box.sub(boxes).toInt32(),count);
    const caches=order.add(0xa48).readPointer(),cacheCount=order.add(0xa50).readS32();
    if(index<0||cacheCount!==count||caches.isNull())return null;
    const damageId=caches.add(index*400+1).readU8();
    if(damageId===255)return {hitbox_index:index,damage_id:damageId,already_hit_target:false};
    stats.native_hit_history_queries++;
    // Exact read-only rejection used by UAttackComponent::HandleHitResult.
    return {hitbox_index:index,damage_id:damageId,
        already_hit_target:native.actorAlreadyHit(attack.add(0x670),binding.pawn,damageId)!==0};
}
function canPrepareGuard(matrix,blocksBack,inputState,seconds,window){
    // No guessed future impact point. Early Guard requires the game's explicit
    // omnidirectional guard property; other profiles retain real-contact checks.
    return !!(matrix&2)&&blocksBack&&!!inputState&&!guardClearlyUnavailable(inputState)&&
        !inputState.ignored_parry&&parryInputTimeReached(seconds,window);
}
function nativeParryWindow(b){
    const db=native.guardDB(b.defense);if(db.isNull())return null;
    const range=db.add(0xaec),lower=range.add(4).readFloat()/60,upper=range.add(12).readFloat()/60;
    if(range.readU8()>1||range.add(8).readU8()>1||!Number.isFinite(lower)||!Number.isFinite(upper)||upper<=lower)return null;
    const condition=native.getInputCondition(b.controller,9);if(condition.isNull())return null;
    // Same virtual buffer-duration query used by original GuardAbility processing.
    const input_buffer=vfn(condition,0x48,'float',['pointer','uint8'])(condition,9);
    if(!Number.isFinite(input_buffer)||input_buffer<=0)return null;
    return {lower,upper,input_buffer};
}
function sameNativeAvoidRequest(pending,current){
    return !!(pending&&current.ability_active&&current.order_running===true&&!current.dodge_in_stack&&
        pending.pawn_id===current.pawn_id&&pending.ability_id===current.ability_id&&
        pending.order_id===current.order_id&&pending.ending_order===current.ending_order);
}
function protectionStillPending(b,state,attacker,box,mirror,inputState=null){
    if(pendingDodge?.state===state)return true;
    if(!state.issued)return false;
    // A previous input receipt is not future protection. Recheck this hit's
    // original window before suppressing a fresh native response.
    if(state.action===9&&(inputState?.deflect_covers_incoming===true||
        !inputState&&nativeDeflectCoversIncoming(b,state.delay,guardInputState(b))))return true;
    if(state.action===7){
        if(queryAvoidWindow(b,attacker,box,mirror).dismissal_allowed)return true;
        const ability=b.dodge,o=state.avoid_request;
        if(!ability.isNull()&&o&&identity(ability)===o.ability_id&&b.pawnId===o.pawn_id&&
            ability.add(0x390).readU8()!==0&&ability.add(0x4f4).readU8()===o.order_id&&
            ability.add(0x4f5).readU8()===o.ending_order&&nativeAvoidOrderRunning(b,ability))return true;
    }
    if(state.action===10){
        if(queryAvoidWindow(b,attacker,box,mirror).dismissal_allowed)return true;
        // Deduplicate only the same accepted native request with a real running
        // or pending order. A lingering GAS active flag never extends its life.
        // No protective window or input ownership is fabricated by this receipt.
        const current={pawn_id:b.pawnId,ability_id:b.avoidId,ability_active:b.avoid.add(0x390).readU8()!==0,
            order_id:b.avoid.add(0x4f4).readU8(),ending_order:b.avoid.add(0x4f5).readU8(),
            order_running:nativeAvoidOrderRunning(b),
            dodge_in_stack:native.stateInStack(native.getASM(b.actorInfo),4)!==0};
        if(sameNativeAvoidRequest(state.avoid_request,current)){
            if(!state.duplicate_logged){state.duplicate_logged=true;stats.native_avoid_pending_duplicates++;
                observe('native_avoid_request_pending',{attacker:attacker.toString(),row:fname(box.add(0x28).readU32()),
                    response:state.avoid_request,native_order_running:current.order_running,protective_window:false});}
            return true;
        }
        if(b.avoid.add(0x390).readU8()!==0&&nativeAvoidOrderRunning(b)&&b.defense.add(0x310).readS32()===0&&
            native.stateInStack(native.getASM(b.actorInfo),4)===0)return true;
        // A new native input is allowed only after the original action has
        // stopped protecting and native availability permits a response again.
        // Input unavailability is not proof of protection. In particular, the
        // native Rush-only Dodge phase must reach the legal cancel query below.
    }
    state.issued=false;state.avoid_request=null;state.duplicate_logged=false;state.eligibility_key=null;stats.native_protection_rechecks++;
    return false;
}
function needsNativeMoveCancel(deflect,avoid,canDeflect,canAvoid,state){
    return !!state?.move_interrupt&&(deflect&&canDeflect||avoid&&canAvoid)&&
        !(deflect&&canDeflect&&!guardClearlyUnavailable(state))&&!(avoid&&canAvoid&&state.avoid_available);
}
function needsNativeRushCancel(deflect,avoid,canDeflect,canAvoid,state,dodgeActive,moveX,moveY){
    // Rush is an original Dodge transition, not an authorization to remove any
    // other action. URushAbility itself checks input, speed and activation.
    return !!state?.rush_available&&dodgeActive&&Number.isFinite(moveX)&&Number.isFinite(moveY)&&
        moveX*moveX+moveY*moveY>1e-16&&(deflect&&canDeflect||avoid&&canAvoid)&&
        !(deflect&&canDeflect&&!guardClearlyUnavailable(state))&&!(avoid&&canAvoid&&state.avoid_available);
}
function nativeRecoveryActions(deflect,avoid,canDeflect,canAvoid,state){
    if(!state||!(deflect&&canDeflect||avoid&&canAvoid))return [];
    if(deflect&&canDeflect&&!guardClearlyUnavailable(state)||avoid&&canAvoid&&state.avoid_available)return [];
    const actions=[];
    if(deflect&&canDeflect&&state.parry_from_down)actions.push(122);
    if(state.pushback_cancel)actions.push(165);
    return actions;
}
function findNativeInputAbility(b,action){
    // Read the player's actual registered input handlers. No guessed class or
    // forced activation of an ability absent from the original detector.
    for(let i=0;i<b.abilityCount;i++){
        const ability=weak(b.abilityArray.add(i*8));if(ability.isNull())continue;
        const count=ability.add(0x450).readS32();if(count<0||count>64)throw Error('Invalid native input handler');
        const inputs=ability.add(0x448).readPointer();
        for(let j=0;j<count;j++)if(inputs.add(j*80).readU8()===action)return ability;
    }
    return NIL;
}
function tryNativeRecoveryInput(b,state,canDeflect,canAvoid,attacker,box){
    if(!inputFrame||inputFrame.recoveryRequested)return state;
    const actions=nativeRecoveryActions(wanted.deflect,wanted.avoid,canDeflect,canAvoid,state);
    for(const action of actions){
        if(!nativeRecoveryActions(wanted.deflect,wanted.avoid,canDeflect,canAvoid,state).includes(action))continue;
        const ability=findNativeInputAbility(b,action);if(ability.isNull())continue;
        const handle=ability.add(0x338).readU32();
        // Generic availability is only the first gate. Original GAS/Blueprint skill
        // eligibility must also accept the player's real state, unlocks and tags.
        if(!native.canActivate(ability,handle,b.actorInfo,NIL,NIL,NIL))continue;
        const pad=native.getPad(b.controller);if(pad.isNull())return state;
        inputFrame.recoveryRequested=true;stats.native_recovery_requests++;
        const s={b,action,owned:false,stack:pad.add(0x710)},trace=activationTrace.data,previousTarget=trace.add(8).readPointer();
        let accepted=false,queued=false;active++;
        try{
            const best=native.bestAction(b.controller,action,NIL)!==0;
            queued=best||enqueueAction(s,action).queued;
            if(!best){stats.input_requests++;if(queued)stats.queued_inputs++;}
            if(queued){
                trace.add(8).writePointer(ability);const calls=trace.add(20).readU32();
                withPriorityAction(action,()=>vfn(ability,0x478,'uint8',['pointer','float','pointer','uint32'])(ability,0,b.actorInfo,handle));
                accepted=trace.add(20).readU32()!==calls&&trace.add(24).readU32()!==0;
            }
            if(accepted)stats.native_recovery_accepted++;
            const after=guardInputState(b);
            observe('native_recovery_input',{action,name:action===122?'ParryFromDown':'PushbackCancel',queued,accepted,
                original_order:{start:ability.add(0x4f4).readU8(),end:ability.add(0x4f5).readU8(),active:ability.add(0x390).readU8()!==0},
                before:state,after,player_action:playerActionState(b),hit:{attacker:attacker.toString(),row:fname(box.add(0x28).readU32())}});
            if(accepted)return after;
            state=after;
        }finally{trace.add(8).writePointer(previousTarget);try{release(s);}finally{active--;}}
    }
    return state;
}
function tryNativeResponseCancel(b,state,canDeflect,canAvoid,attacker,box,mirror){
    if(!inputFrame||inputFrame.cancelRequested)return state;
    let action=needsNativeMoveCancel(wanted.deflect,wanted.avoid,canDeflect,canAvoid,state)?14:0;
    let asm=NIL,dodgeActive=false,movement=null;
    if(!action&&state.rush_available&&!b.rush.isNull()&&
        !(wanted.deflect&&canDeflect&&!guardClearlyUnavailable(state))&&!(wanted.avoid&&canAvoid&&state.avoid_available)){
        asm=native.getASM(b.actorInfo);dodgeActive=native.stateInStack(asm,4)!==0;
        if(dodgeActive){native.actionVector(queryScratch.vector,b.controller,12,0);
            movement={x:queryScratch.vector.readFloat(),y:queryScratch.vector.add(4).readFloat()};
            if(needsNativeRushCancel(wanted.deflect,wanted.avoid,canDeflect,canAvoid,state,dodgeActive,movement.x,movement.y))action=8;}
    }
    if(!action)return state;
    // Keep an already effective native window; cancellation is not a success override.
    if(canAvoid&&queryAvoidWindow(b,attacker,box,mirror).dismissal_allowed)return state;
    const pad=native.getPad(b.controller);if(pad.isNull())return state;
    const s={b,action,owned:false,stack:pad.add(0x710)};
    const existing=hasTicket(s.stack,action)||native.bestAction(b.controller,action,NIL)!==0;
    inputFrame.cancelRequested=true;stats.native_cancel_requests++;if(action===8)stats.native_rush_requests++;active++;
    let after=state;
    try{
        const queued=existing?{queued:true}:enqueueAction(s,action);
        if(!existing){stats.input_requests++;if(queued.queued)stats.queued_inputs++;}
        // Original TryToMoveInterrupt rechecks IsAvailable(14) before PopActionState.
        // No forced cancellation, availability write or input-vector fabrication.
        let accepted=false;
        if(queued.queued){
            if(action===14)accepted=withPriorityAction(14,()=>native.tryMoveInterrupt(b.pawn,native.getASM(b.actorInfo)))!==0;
            else{
                // Original Rush processing consumes the existing real movement
                // input, then may pop Dodge itself. Its return is always false;
                // verify the native action stack and later defense instead.
                withPriorityAction(8,()=>native.rushProcess(b.rush,0,b.actorInfo,b.rush.add(0x338).readU32()));
                accepted=dodgeActive&&native.stateInStack(asm,4)===0;
                if(accepted)stats.native_rush_cancelled_dodge++;
            }
        }
        if(accepted)stats.native_cancel_accepted++;
        after=guardInputState(b);
        const responseAvailable=wanted.deflect&&canDeflect&&!guardClearlyUnavailable(after)||wanted.avoid&&canAvoid&&after.avoid_available;
        if(accepted&&responseAvailable)stats.native_cancel_response_available++;
        if(action===8&&accepted&&responseAvailable)stats.native_rush_response_available++;
        observe('native_response_cancel',{action:action===14?'MoveInterrupt':'Rush',accepted,reused_player_input:existing,response_available:!!responseAvailable,movement,
            before:state,after,hit:{attacker:attacker.toString(),row:fname(box.add(0x28).readU32())}});
    }finally{try{release(s);}finally{active--;}}
    return after;
}
function prepareGuard(c,gauge){
    const b=binding;if(!inputFrame||preparedGuard||!c||c.state.issued||b.defense.add(0x2a3).readU8()===2||b.defense.add(0x1fc).readU8()!==0)return;
    const window=nativeParryWindow(b),current=guardInputState(b);
    if(!window||!canPrepareGuard(c.matrix,b.defense.add(0x2a1).readU8()!==0,current,c.seconds,window))return;
    const s={b,action:9,phase:'pre-ability-input',owned:false,ownedGuard:false,stack:NIL,deferToNativeFrame:true,state:c.state,candidate:c,
        request:{action:'Parry',request_path:'Guard + Parry inputs before original ability processing',source:c.source,
            qualification:'native_matrix_omnidirectional_target_and_compatibility',delay_seconds:c.seconds,parry_window:window,
            pressure_percent:gauge?.pressure_percent,threshold:settings.structure_threshold,matrix:c.matrix,
            native_input_before:current,guard_before:b.defense.add(0x2a3).readU8(),queued:false,activated:false,
            hit:{attacker:c.attacker.toString(),row:fname(c.box.add(0x28).readU32()),matrix:c.matrix}}};
    preparedGuard=s;active++;stats.early_guard_requests++;s.priorityKey='native_guard_input:'+b.pawnId+':'+stats.early_guard_requests;
    try{submit(s);}catch(e){release(s);preparedGuard=null;throw e;}finally{active--;}
}
function finishPreparedGuard(){
    const s=preparedGuard;if(!s)return;preparedGuard=null;
    try{
        if(!s.request.native_processed){stats.early_guard_unprocessed++;s.request.reason??='native_guard_processor_not_reached';}
        if(s.request.native_processed&&s.request.queued&&s.request.guard_after===2){
            s.state.issued=true;s.state.action=9;stats.early_guard_windows++;stats.native_windows++;
        }
        lastRequest=s.request;observe('early_native_guard',s.request);
    }finally{release(s);}
}
function rejectedGuardCanUseAvoid(deflect,avoid,request,matrix,seconds,available){
    return !!(deflect&&avoid&&request?.native_processed&&request.queued&&request.best_action&&
        (request.guard_after===0||request.guard_after===1)&&(matrix&1)&&inputTimeReached(seconds)&&available);
}
function tryPostGuardAvoid(s){
    const b=s.b,c=s.candidate;
    if(!c||stopping||!inputFrame||!valid(b)||s.request.avoid_fallback)return;
    // A nominal Guard availability does not promise a new Deflect window.
    // Use the result of the real Guard processor before asking the original
    // Avoid ability to take over. Never alter Guard, availability or impact.
    const types=nativeEvasionTypes(b,c.attacker,c.box,c.mirror,c.matrix);
    const available=evasionState(guardInputState(b),types).avoid_available;
    if(!rejectedGuardCanUseAvoid(wanted.deflect,wanted.avoidAll,s.request,c.matrix,c.seconds,available))return;
    const before=guardInputState(b);
    // Only release tickets created by this request. Existing player tickets stay
    // in the game's normal buffer; this is not a forced Guard/order cancellation.
    release(s);
    stats.native_post_guard_avoid_requests++;
    const result=requestAvoid({...c,action:10,fallback:true,inputState:before,
        qualification:'native_guard_processed_without_deflect_then_native_avoid'},b.gauge);
    const dodgePending=result?.action==='Dodge'&&pendingDodge?.request===result;
    const accepted=dodgePending?null:result?.activation_result===true;
    if(accepted)stats.native_post_guard_avoid_accepted++;
    s.request.avoid_fallback={attempted:true,accepted,pending_dodge:dodgePending,delay_seconds:c.seconds,
        native_guard_after:s.request.guard_after,avoid_request:result??null};
    if(dodgePending)pendingDodge.guardHandoff=s.request.avoid_fallback;
    observe('native_guard_avoid_handoff',{hit:s.request.hit,delay_seconds:c.seconds,
        guard_result:s.request.guard_after,before,accepted,pending_dodge:dodgePending,avoid_after:avoidState(b)});
}
function observeThrowable(p,phase,extra={}){
    const b=binding;if(stopping||!gameThread()||!valid(b))return;
    const target=weak(p.add(0x3b4)),instigator=weak(p.add(0x348)),flightState=p.add(0x778).readU8();
    if(!eq(target,b.pawn)&&(!isNativeFreeFlight(flightState,false)||instigator.isNull()||eq(instigator,b.pawn)))return;
    const seconds=native.throwableTime(p),hc=p.add(0x518).readPointer();
    let aiWindow=null;try{aiWindow=throwableWindow(p);}catch(_){}
    observe('native_throwable_lifecycle',{phase,projectile:p.toString(),state:p.add(0x778).readU8(),
        target:target.toString(),instigator:instigator.toString(),target_bound:eq(target,b.pawn),
        row:hc.isNull()?null:fname(hc.add(0x278).readU32()),
        delay_seconds:Number.isFinite(seconds)&&seconds<1e6?seconds:null,ai_planning_window:aiWindow,
        input_time_reached:inputTimeReached(seconds),native_avoid_available:actionAvailable(b,10),
        native_input_state:phase==='released'||phase==='released_freely'?guardInputState(b):null,...extra});
}
function requestAvoid(c,gauge){
    const b=binding;if(!c||c.state.issued||pendingDodge)return null;
    if(excludesNativeMiss(c.state.in_range,c.state.spatial_result))return null;
    // All callers, including Guard and multi-enemy handoffs, use the same
    // native type query. A generic defense-matrix bit does not permit every type.
    const types=nativeEvasionTypes(b,c.attacker,c.box,c.mirror,c.matrix),input=guardInputState(b),action=evasionAction(types,input);
    if(action===7)return requestDodge({...c,evasion_types:types},gauge);
    if(action!==10||!input.avoid_available)return null;
    const direction=selectNativeAvoidInput(b,types);
    if(!direction){if(types.dodge&&input.dodge_available)return requestDodge({...c,evasion_types:types},gauge);return null;}
    const s={b,action:10,phase:'input-prediction',owned:false,stack:NIL,attacker:c.attacker,hitbox:c.box,mirror:c.mirror,
        avoidInput:direction,
        request:{action:'Avoid',native_evasion_types:types.types,qualification:c.qualification,source:c.source,delay_seconds:c.seconds,
            source_state:{order_id:c.state.order_id??null,box:c.state.box??null,service:c.state.native_service??null},
            native_input_state:c.inputState??null,native_guard_unavailable_fallback:!!c.fallback,
            native_parry_dispatch_handoff:!!c.native_parry_dispatch_handoff,
            pressure_percent:gauge?.pressure_percent,threshold:settings.structure_threshold,matrix:c.matrix,
            guard_before:b.defense.add(0x2a3).readU8(),queued:false,activated:null,
            hit:{attacker:c.attacker.toString(),row:fname(c.box.add(0x28).readU32()),matrix:c.matrix,parriable:c.row.add(0x1b2).readU8()!==0}}};
    active++;stats.early_avoid_requests++;
    try{submit(s);if(s.request.activated){c.state.issued=true;c.state.action=10;c.state.duplicate_logged=false;
            c.state.avoid_request={pawn_id:b.pawnId,ability_id:b.avoidId,order_id:b.avoid.add(0x4f4).readU8(),ending_order:b.avoid.add(0x4f5).readU8()};
            stats.early_avoid_activated++;if(c.fallback)stats.native_guard_unavailable_fallbacks++;}
        lastRequest=s.request;observe('early_native_avoid',s.request);return s.request;
    }finally{try{release(s);}finally{active--;}}
}
function requestDodge(c,gauge){
    const b=binding,ability=b.dodge;
    if(pendingDodge||!wanted.avoid||ability.isNull()||identity(ability)!==b.dodgeId||
        !eq(findNativeInputAbility(b,7),ability)||!actionAvailable(b,7)||
        !native.canActivate(ability,ability.add(0x338).readU32(),b.actorInfo,NIL,NIL,NIL)||
        !evasionInputTimeReached(b,c.seconds,7))return null;
    const pad=native.getPad(b.controller);if(pad.isNull())return null;
    const direction=selectNativeDodgeInput(b,c);if(!direction)return null;
    const s={b,action:7,owned:false,stack:pad.add(0x710),state:c.originalState??c.state,ability,abilityId:b.dodgeId,
        direction,threat_current:true,directionContext:{attacker:c.attacker,attackerId:identity(c.attacker),native_allowed_directions:direction.native_allowed_directions},
        request:{action:'Dodge',source:c.source,delay_seconds:c.seconds,native_evasion_types:c.evasion_types.types,
            request_path:'InputStack then original registered Dodge ProcessForPlayer',queued:false,activated:false,
            pressure_percent:gauge?.pressure_percent,threshold:settings.structure_threshold,native_direction_input:direction,
            hit:{attacker:c.attacker.toString(),row:fname(c.box.add(0x28).readU32()),matrix:c.matrix}}};
    active++;
    try{
        const existing=hasTicket(s.stack,7),best=withPriorityAction(7,()=>native.bestAction(b.controller,7,NIL)!==0);
        s.request.reused_player_input=existing||best;
        s.request.queued=deliverNativeDodgeInput(s);
        if(!s.request.queued){release(s);return null;}
        stats.native_dodge_requests++;s.priorityKey='native_dodge_input:'+b.pawnId+':'+stats.native_dodge_requests;
        pendingDodge=s;lastRequest=s.request;
        publishInputPriority(priorityScan?.priority??lastPriorityReceipt);
        observe('early_native_dodge',s.request);return s.request;
    }catch(e){release(s);throw e;}finally{active--;}
}
function finishPendingDodge(reason,accepted=false){
    const s=pendingDodge;if(!s)return;pendingDodge=null;
    s.request.reason=reason;s.request.activated=accepted;
    if(s.guardHandoff){s.guardHandoff.accepted=accepted;s.guardHandoff.pending_dodge=false;
        s.request.guard_handoff_result={accepted,reason};if(accepted)stats.native_post_guard_avoid_accepted++;}
    try{
        if(accepted){
            const start=s.ability.add(0x4f4).readU8(),end=s.ability.add(0x4f5).readU8();
            s.state.issued=true;s.state.action=7;s.state.avoid_request={pawn_id:s.b.pawnId,ability_id:s.abilityId,order_id:start,ending_order:end};
            ownedDefense={...s.state.avoid_request,action:7,key:'native_dodge:'+s.b.pawnId+':'+start+':'+end,stage:'native_dodge_order'};
            s.request.native_order=s.state.avoid_request;stats.native_dodge_accepted++;
        }else stats.native_dodge_unaccepted++;
        // Only remove our still-current ticket on the original GameThread.
        // A manual refresh transfers ownership back to the player (see hook).
        if(valid(s.b)&&eq(native.getPad(s.b.controller).add(0x710),s.stack))release(s);
        else s.owned=false;
        if(s.deflectHandoff){
            if(accepted)stats.guard_handoff_accepted++;
            observe('native_defense_handoff_result',{...s.deflectHandoff,input_accepted:accepted,pending_dodge:false,reason,
                native_order:s.request.native_order??null});
        }
        lastRequest=s.request;observe('native_dodge_input_result',s.request);
    }finally{if(inputPriority)publishInputPriority(lastPriorityReceipt);}
}
function maintainPendingDodge(){
    const s=pendingDodge;if(!s)return;
    if(stopping||!wanted.avoid||!valid(s.b)||binding!==s.b||health(s.b)?.current<=0){finishPendingDodge('disabled_or_binding_changed');return;}
    let sameAbility=false;try{sameAbility=identity(s.ability)===s.abilityId;}catch(_){}
    if(!sameAbility){finishPendingDodge('native_ability_expired');return;}
    const pad=native.getPad(s.b.controller);
    if(pad.isNull()||!eq(pad.add(0x710),s.stack)){s.owned=false;finishPendingDodge('native_input_pad_changed');return;}
    if(!hasTicket(s.stack,7)){
        s.owned=false;
        // Original Dodge may already have consumed the input while gathering
        // direction across frames. Its own waiting flags, not a trainer timer,
        // determine whether that native request is still in progress.
        if(s.native_seen&&(s.ability.add(0x574).readU8()||s.ability.add(0x588).readU8()))return;
        finishPendingDodge('native_input_consumed_or_expired');
    }
}
function qualifyNativeHandoff(b,c){
    const types=nativeEvasionTypes(b,c.attacker,c.box,c.mirror,c.matrix);
    const action=evasionAction(types,guardInputState(b));
    if(!action||!evasionInputTimeReached(b,c.seconds,action)||queryAvoidWindow(b,c.attacker,c.box,c.mirror).dismissal_allowed)return null;
    return {...c,action,evasion_types:types,source:'native_deflect_handoff',
        qualification:'native_structure_break_and_other_incoming_hit',state:{issued:false}};
}
function otherNativeIncoming(b,currentAttacker){
    let candidate=null;
    for(const [key,state]of threats){
        if(!state.attacker||key.startsWith('throw:')||eq(state.attacker,currentAttacker))continue;
        const attacker=state.attacker;
        try{if(identity(attacker)!==key)continue;}catch(_){continue;}
        const attack=attacker.add(0x1308).readPointer(),orders=attacker.add(0x870).readPointer();
        if(attack.isNull()||orders.isNull())continue;
        const iface=native.attackInterface(orders,2,1);if(iface.isNull())continue;
        const order=vfn(iface,8,'pointer',['pointer'])(iface);
        if(order.isNull()||!eq(native.orderTarget(order),b.pawn))continue;
        const next=nextNativeThreat(attack,iface,order);if(!next||next.hit_history?.already_hit_target)continue;
        const {box,seconds,mirror}=next;
        const row=native.getRow(box,1);if(row.isNull())continue;
        const matrix=row.add(0x234).readU32();
        if(!(matrix&1)||!compatible(b,box,attacker,b.pawn))continue;
        const inRange=native.attackRange(attacker,b.pawn)!==0;
        if(excludesNativeMiss(inRange,nativeSpatialQualification(b,attacker,attack,iface,order,box,mirror,state,inRange)))continue;
        const c=qualifyNativeHandoff(b,{attacker,box,row,matrix,mirror,seconds,origin:'native_melee',originalState:state});
        if(c&&(!candidate||seconds<candidate.seconds))candidate=c;
    }
    // The second impact may be a native projectile, even from the same attacker.
    // Reuse the established native flight/detection queries, not a weapon name
    // or a second trajectory predictor. Expired or already-protective flights do
    // not issue another input.
    for(const entry of physicalSources.values()){
        if(entry.kind!=='throwable')continue;
        const p=entry.p;
        try{if(identity(p)!==entry.id)continue;}catch(_){continue;}
        const targetTime=nativeTargetedProjectileTime(b,p),free=targetTime===null?nativeFreeProjectileThreat(b,entry):null;
        if(targetTime===null&&!free)continue;
        const hc=p.add(0x518).readPointer();if(hc.isNull())continue;
        const box=free?.box??hc.add(0x250),row=native.getRow(box,1);if(row.isNull())continue;
        const matrix=row.add(0x234).readU32();if(!(matrix&1))continue;
        const owner=weak(hc.add(0x530)),attacker=owner.isNull()?p:owner;
        if(eq(attacker,b.pawn)||!compatible(b,box,attacker,b.pawn))continue;
        const seconds=free?.seconds??targetTime,mirror=hc.add(0x5fd).readU8();
        const state=threats.get('throw:'+entry.id);
        const sameFlight=state&&state.flight===(entry.flight??0)&&state.box===box.add(0x28).readU64().toString();
        const c=qualifyNativeHandoff(b,{attacker,box,row,matrix,mirror,seconds,
            origin:free?'native_free_projectile':'native_throwable',originalState:sameFlight?state:null});
        if(c&&(!candidate||seconds<candidate.seconds))candidate=c;
    }
    return candidate;
}
function nativeActionOrderReceipt(b){
    // Read-only view of OrderManager's running/pending lists. This receipt never
    // cancels an order; the original input ability does its own PlayOrder work.
    try{
        const orders=b.pawn.add(0x870).readPointer();if(orders.isNull())return {orders:[]};
        const manager=orders.add(0x248),result=[],seen=new Set();
        for(const [offset,stride,phase]of [[0xa8,16,'running'],[0xb8,48,'pending']]){
            const array=manager.add(offset).readPointer(),count=manager.add(offset+8).readS32();
            if(count<0||count>256)throw Error('Invalid native order list');
            for(let i=0;i<count;i++){
                const item=array.add(i*stride);if(phase==='pending'&&item.readU8()!==0)continue;
                const order=(phase==='pending'?item.add(8):item).readPointer();
                if(order.isNull()||seen.has(order.toString())||vfn(order,0x70,'uint8',['pointer'])(order)!==2)continue;
                seen.add(order.toString());const id=order.add(0x38).readU8();
                result.push({order:order.toString(),id,type:vfn(order,0x28,'uint8',['pointer'])(order),phase,
                    pending_cancel:native.orderPendingCancel(manager,id,0)!==0});
            }
        }
        return {orders:result};
    }catch(e){return {orders:[],error:String(e)};}
}
function captureNativeDeflectHandoff(impact,request){
    const b=binding;
    if(stopping||active||!wanted.avoid||!gameThread()||!valid(b)||impact.add(0x1e).readU8()!==2||
        b.defense.add(0x2a3).readU8()!==2||!actionAvailable(b,10)&&!actionAvailable(b,7))return;
    const attacker=weak(request.add(0xe4));if(attacker.isNull()||!isA(attacker,'FightingCharacter'))return;
    const deflect=native.deflectImpact(request.add(0x110));
    if(deflect.isNull()||deflect.add(0x38).readU8()===0)return;
    const enemyDefense=attacker.add(0x12a8).readPointer();if(enemyDefense.isNull())return;
    let damage=impact.add(0x58).readFloat();
    const ownAttack=b.pawn.add(0x1308).readPointer();
    // Same original override read used immediately before the game's own query.
    if(!ownAttack.isNull()&&ownAttack.add(0xc85).readU8())damage=ownAttack.add(0xc8c).readFloat();
    if(!Number.isFinite(damage)||native.guardWillBreak(enemyDefense,damage)!==1)return;
    const next=otherNativeIncoming(b,attacker);if(!next)return;
    // Capture the pre-settlement structure query, but DO NOT submit input here.
    // OnHitDefense still has to enqueue its DeflectSB and cancel orders. An
    // Avoid queued on entry is replaced by those later native orders (0.5.23).
    stats.guard_handoff_intents++;
    return {b,attacker,attackerId:identity(attacker),current_hit:describeHit(request),structure_damage:damage,
        predicted_next:{attacker:next.attacker.toString(),row:fname(next.box.add(0x28).readU32()),source:next.origin,delay_seconds:next.seconds},
        orders_before:nativeActionOrderReceipt(b),before:avoidState(b)};
}
function finishNativeDeflectHandoff(s){
    if(!s||stopping||active||!wanted.avoid||!gameThread()||binding!==s.b||!valid(s.b))return;
    const b=s.b;
    try{if(identity(s.attacker)!==s.attackerId)return;}catch(_){return;}
    const afterCallback=nativeActionOrderReceipt(b);
    const reactions=afterCallback.orders.filter(o=>o.type===47&&!o.pending_cancel&&
        !s.orders_before.orders.some(old=>old.order===o.order));
    // Only react to an order actually produced by the original callback.
    // Predictions and a successful input return are not protective windows.
    if(!reactions.length)return;
    const next=otherNativeIncoming(b,s.attacker);
    if(!next){observe('native_defense_handoff_deferred',{reason:'next_native_response_no_longer_qualified',
        current_hit:s.current_hit,predicted_next:s.predicted_next,native_input_state:guardInputState(b),orders_after_callback:afterCallback});return;}
    stats.guard_handoff_requests++;
    const result=requestAvoid(next,updateStructure(b));
    const pending=!!(result?.action==='Dodge'&&pendingDodge?.request===result);
    const accepted=pending?null:!!next.state.issued;
    if(accepted){
        stats.guard_handoff_accepted++;
        if(next.originalState){next.originalState.issued=true;next.originalState.action=next.state.action;
            next.originalState.avoid_request=next.state.avoid_request;next.originalState.duplicate_logged=false;}
    }
    const receipt={reason:'native_structure_break_reaction_before_other_hit',phase:'after_original_guard_callback',
        current_hit:s.current_hit,next_hit:{attacker:next.attacker.toString(),row:fname(next.box.add(0x28).readU32()),source:next.origin},
        delay_seconds:next.seconds,original_structure_break:true,structure_damage:s.structure_damage,
        input_accepted:accepted,pending_dodge:pending,before:s.before,after:avoidState(b),
        orders_before:s.orders_before,orders_after_callback:afterCallback,orders_after_input:nativeActionOrderReceipt(b)};
    if(pending)pendingDodge.deflectHandoff=receipt;
    observe('native_defense_handoff',receipt);
}
function collectThrowables(b,gauge,candidate,seen,allowEarlyGuard,reserveOnly=false,parryWindow=null){
    for(const [key,entry]of physicalSources){
        if(entry.kind!=='throwable')continue;
        const p=entry.p;
        try{if(identity(p)!==entry.id){physicalSources.delete(key);continue;}}
        catch(_){physicalSources.delete(key);continue;}
        const targetTime=nativeTargetedProjectileTime(b,p),targetBound=targetTime!==null;
        const free=targetBound?null:nativeFreeProjectileThreat(b,entry);
        if(!targetBound&&!free)continue;
        const hc=p.add(0x518).readPointer();if(hc.isNull())continue;
        const box=free?.box??hc.add(0x250),row=native.getRow(box,1);if(row.isNull())continue;
        const matrix=row.add(0x234).readU32();if(!(matrix&3))continue;
        const seconds=free?.seconds??targetTime;if(!Number.isFinite(seconds)||seconds<0||seconds>1e6)continue;
        const threatKey='throw:'+entry.id,old=threats.get(threatKey),boxKey=box.add(0x28).readU64().toString();
        const source=free?'native_free_projectile':'native_throwable',flight=entry.flight??0;
        const state=old&&old.box===boxKey&&old.flight===flight?old:{box:boxKey,flight,issued:false};
        state.delay=seconds;threats.set(threatKey,state);seen.add(threatKey);
        if(!state.logged){
            state.logged=true;stats.throwable_flights++;if(free)stats.native_free_flights++;
            // AI planning windows are diagnostic only. They can expire before
            // the projectile is close enough for the player's actual input.
            try{state.ai_planning_window=throwableWindow(p);}catch(_){}
            observe('native_throwable_candidate',{projectile:key,target:b.pawn.toString(),delay_seconds:seconds,
                source,flight,native_flight_state:p.add(0x778).readU8(),native_target_time:targetTime,
                native_hit_fraction:free?.native_hit_fraction??null,native_query_horizon:free?.horizon??null,
                ai_planning_window:state.ai_planning_window??null,row:fname(box.add(0x28).readU32())});
        }
        const sourceAttacker=weak(hc.add(0x530)),attacker=sourceAttacker.isNull()?p:sourceAttacker;
        if(eq(attacker,b.pawn)||!compatible(b,box,attacker,b.pawn)){stats.native_incompatible++;continue;}
        const root=p.add(0x190).readPointer();if(root.isNull())continue;
        const mirror=hc.add(0x5fd).readU8(),canDeflect=predictiveGuard(b,box,row,attacker,mirror,root.add(0x1e0));
        const types=nativeEvasionTypes(b,attacker,box,mirror,matrix),canAvoid=types.normal||types.dodge;
        const rawInput=guardInputState(b),evasion=evasionAction(types,rawInput);
        const evasionTime=evasionInputTimeReached(b,seconds,evasion);
        rawInput.deflect_covers_incoming=!!(canDeflect&&nativeDeflectCoversIncoming(b,seconds,rawInput));
        noteNativeIncoming(b,state,source,attacker,box,matrix,seconds,canDeflect&&b.defense.add(0x2a1).readU8()!==0,gauge,canAvoid,types.dodge,mirror);
        if(reserveOnly||pendingDodge)continue;
        if(!evasionTime&&!(allowEarlyGuard&&wanted.deflect&&canDeflect&&parryInputTimeReached(seconds,parryWindow)))continue;
        if(protectionStillPending(b,state,attacker,box,mirror,rawInput))continue;
        let inputState=evasionState(rawInput,types);
        inputState=evasionState(tryNativeResponseCancel(b,inputState,canDeflect,canAvoid,attacker,box,mirror),types);
        inputState=evasionState(tryNativeRecoveryInput(b,inputState,canDeflect,canAvoid,attacker,box),types);
        if(inputState.deflect_covers_incoming===undefined)
            inputState.deflect_covers_incoming=!!(canDeflect&&nativeDeflectCoversIncoming(b,seconds,inputState));
        const canIssueParry=!!(allowEarlyGuard&&inputFrame&&!preparedGuard&&!state.issued&&parryWindow&&
            b.defense.add(0x2a3).readU8()!==2&&b.defense.add(0x1fc).readU8()===0&&
            canPrepareGuard(matrix,b.defense.add(0x2a1).readU8()!==0,inputState,seconds,parryWindow));
        const choice=dispatchablePredictionChoice(
            predictionResponseChoice(canDeflect,canAvoid,gauge?.pressure_percent??0,inputState),canIssueParry,canAvoid,inputState);
        if(choice.action===10&&!evasionInputTimeReached(b,seconds,inputState.native_evasion_action))continue;
        if(choice.action!==10&&!(choice.action===9&&allowEarlyGuard))continue;
        stats.throwable_candidates++;
        if(!candidate||seconds<candidate.seconds)candidate={action:choice.action===10?inputState.native_evasion_action:choice.action,evasion_types:types,source,qualification:free?'native_movement_hit_result_time_and_compatibility':'native_target_time_and_compatibility',attacker,box,row,matrix,mirror,seconds,state,inputState,fallback:choice.fallback,native_parry_dispatch_handoff:!!choice.native_parry_dispatch_handoff};
    }
    return candidate;
}
function nativeThrowNotifies(animation){
    const id=identity(animation),array=animation.add(0x80).readPointer(),count=animation.add(0x88).readS32();
    if(count<0||count>1024)throw Error('Invalid native animation notify list');
    const key=id+':'+array+':'+count,cached=throwAnimationCache.get(key);if(cached)return cached;
    if(!throwNotifyClass)throwNotifyClass=native.throwNotifyClass();
    if(throwNotifyClass.isNull())return [];
    const q=throwPreparationScratch,result=[];q.predicate.writePointer(throwNotifyClass);q.predicate.add(8).writeU8(1);
    // Borrow original events through the same predicate as FindNotifyByClass.
    // The TArray view is private; the animation's event list is never changed.
    for(let index=0;index<count;){
        q.view.writePointer(array.add(index*184));q.view.add(8).writeS32(count-index);q.view.add(12).writeS32(count-index);
        const event=native.findThrowNotify(q.view,q.predicate);if(event.isNull())break;
        const offset=event.sub(array).toInt32();
        if(offset<index*184||offset>=count*184||offset%184!==0)throw Error('Invalid native notify result');
        const notify=event.add(0x48).readPointer();if(!notify.isNull())result.push({event,notify});
        index=offset/184+1;
    }
    throwAnimationCache.set(key,result);return result;
}
function nativeThrowPrototype(attacker,notify,order){
    if(isA(notify,'ThrowMultipleObjectsNotify')){
        const cls=notify.add(0x88).readPointer();if(cls.isNull())return NIL;
        const cdo=cls.add(0x118).readPointer();
        return !cdo.isNull()&&isA(cdo,'ThrowableActor')?cdo:NIL;
    }
    // Match ThrowObjectNotify's own movable selection, including the original
    // UseMovable order subtype; ordinary throw orders use the native default 5.
    const useMovable=native.useMovableOrder(order),action=useMovable.isNull()?5:useMovable.add(0x108).readU8();
    const object=native.usedMovable(attacker,action);
    return !object.isNull()&&isA(object,'ThrowableActor')?object:NIL;
}
function collectNativeThrowIntents(b,attacker,orders,gauge,seen){
    const q=throwPreparationScratch,started=Date.now();
    q.orders.writePointer(NIL);q.orders.add(8).writeU64(0);
    try{
        native.runningActionOrders(orders,q.orders,1);
        const count=q.orders.add(8).readS32(),array=q.orders.readPointer();
        if(count<0||count>256)throw Error('Invalid native action order list');
        for(let i=0;i<count;i++){
            const order=array.add(i*16).readPointer();
            if(order.isNull()||!eq(order.add(0x30).readPointer(),attacker))continue;
            const animation=vfn(order,0x100,'pointer',['pointer'])(order);
            if(animation.isNull()||!isA(animation,'AnimSequence'))continue;
            const notifications=nativeThrowNotifies(animation);if(!notifications.length)continue;
            const orderId=order.add(0x38).readU8(),target=native.orderTarget(order);
            const remaining=vfn(order,0xe8,'float',['pointer'])(order),mirror=vfn(order,0x108,'uint8',['pointer'])(order);
            if(!Number.isFinite(remaining)||remaining<0)continue;
            for(const {notify,event}of notifications){
                const key=identity(attacker)+':'+order+':'+orderId+':'+order.add(0x20).readU64()+':'+notify;
                seen.add(key);
                const info={attacker:attacker.toString(),order:order.toString(),order_id:orderId,animation:objectLabel(animation),
                    notify:objectLabel(notify),target:target.toString(),native_order_time_left:remaining,
                    native_notify_trigger:native.notifyTriggerTime(event),reservation_only:true};
                let reason='native_order_targets_other';
                const canTrigger=eq(target,b.pawn)&&!!vfn(notify,0x280,'uint8',['pointer','pointer'])(notify,attacker);
                if(eq(target,b.pawn)&&!canTrigger)reason='native_notify_condition_rejected';
                if(canTrigger){
                    const prototype=nativeThrowPrototype(attacker,notify,order);reason='native_throw_data_unavailable';
                    if(!prototype.isNull()&&!prototype.add(0x770).readPointer().isNull()){
                        try{
                            native.throwHitbox(prototype,q.box,b.pawn);
                            const row=native.getRow(q.box,1);
                            if(!row.isNull()){
                                const matrix=row.add(0x234).readU32();info.row=fname(q.box.add(0x28).readU32());info.matrix=matrix;
                                info.prototype=prototype.toString();reason='native_incompatible';
                                if(compatible(b,q.box,attacker,b.pawn)){
                                    const canGuard=!!(matrix&2)&&b.defense.add(0x2a1).readU8()!==0;
                                    const types=nativeEvasionTypes(b,attacker,q.box,mirror,matrix),canAvoid=types.normal||types.dodge;
                                    info.native_avoid_types=types.types;info.native_guard_supported=canGuard;
                                    reason=hasSupportedIncoming(wanted.deflect,wanted.avoid,canGuard,canAvoid,remaining)?'qualified':'enabled_response_unsupported';
                                    if(reason==='qualified'){
                                        const state={box:notify.toString(),order:order+':'+orderId,issued:false};
                                        noteNativeIncoming(b,state,'native_throw_order',attacker,q.box,matrix,remaining,canGuard,gauge,canAvoid);
                                        const reservationKey='native_throw_order:'+attacker+':'+state.box+':'+state.order;
                                        if(priorityScan?.priority?.key===reservationKey){
                                            priorityScan.priority.reservation_only=true;priorityScan.priority.native_notify_trigger=info.native_notify_trigger;
                                            priorityScan.priority.delay_kind='native_order_lifetime';
                                        }
                                    }
                                }
                            }
                        }finally{native.hitboxDataDtor(q.box.add(0x50));Memory.copy(q.box,q.emptyBox,664);}
                    }
                }
                const previous=throwPreparationReceipts.get(key);
                if(previous!==reason){throwPreparationReceipts.set(key,reason);if(reason==='qualified')stats.native_throw_intents++;
                    observe('native_throw_intent',{...info,reason});}
            }
        }
    }finally{
        const count=q.orders.add(8).readS32(),array=q.orders.readPointer();
        if(!array.isNull()){
            if(count>=0&&count<=4096)for(let i=0;i<count;i++)native.releaseOrderRef(array.add(i*16));
            native.free(array);
        }
        q.orders.writePointer(NIL);q.orders.add(8).writeU64(0);
        stats.native_throw_intent_max_ms=Math.max(stats.native_throw_intent_max_ms,Date.now()-started);
    }
}
function predictDefense(allowEarlyGuard=false,reserveOnly=false){
    const b=binding;
    if(priorityScan)priorityScan.priority=null;
    if(stopping||active||(!wanted.avoid&&!wanted.deflect)||!gameThread()||!valid(b)||health(b)?.current<=0)return;
    if(pendingDodge)pendingDodge.threat_current=false;
    stats.prediction_ticks++;
    if(b.defense.add(0x500).readU8()||b.defense.add(0x503).readU8())return;
    const registry=native.targetables(b.pawn),count=registry.add(8).readS32();
    if(count<0||count>4096)throw Error('Invalid native targetable registry');
    const array=registry.readPointer();
    const gauge=updateStructure(b),seen=new Set(),throwSeen=new Set(),parryWindow=allowEarlyGuard&&wanted.deflect?nativeParryWindow(b):null;
    let candidate=null,inputState=null;
    for(let i=0;i<count;i++){
        const component=weak(array.add(i*8));if(component.isNull())continue;
        const attacker=component.add(0xb0).readPointer();
        if(attacker.isNull()||eq(attacker,b.pawn)||!isA(attacker,'FightingCharacter'))continue;
        const attack=attacker.add(0x1308).readPointer(),orders=attacker.add(0x870).readPointer();
        if(attack.isNull()||orders.isNull())continue;
        // A native running throw order can exist before any projectile/hitbox.
        // It only reserves conflicting Dodge input; it never launches defense.
        collectNativeThrowIntents(b,attacker,orders,gauge,throwSeen);
        // Query the actual running order. The comparison helper excludes
        // InterStrike/Release and strikeless phases, even when a later hitbox exists.
        const attackInterface=native.attackInterface(orders,2,1);
        if(attackInterface.isNull())continue;
        const getAddress=attackInterface.readPointer().add(8).readPointer(),getKey=getAddress.toString();
        let getOrder=orderGetters.get(getKey);
        if(!getOrder){getOrder=new NativeFunction(getAddress,'pointer',['pointer'],{scheduling:'exclusive'});orderGetters.set(getKey,getOrder);}
        const order=getOrder(attackInterface);if(order.isNull())continue;
        const next=nextNativeThreat(attack,attackInterface,order);if(!next)continue;
        const {box,seconds,mirror}=next;
        const row=native.getRow(box,1);if(row.isNull())continue;
        const matrix=row.add(0x234).readU32();if(!(matrix&3))continue;
        const key=identity(attacker),boxKey=box.toString(),orderKey=order.toString(),orderId=order.add(0x38).readU8(),old=threats.get(key);
        // Native freeze/prediction can move delay backwards without a new attack.
        const damageId=next.hit_history?.damage_id??null;
        const sameDamage=old?.damage_id==null||old.damage_id===255||old.damage_id===damageId;
        const state=old&&old.box===boxKey&&old.order===orderKey&&old.order_id===orderId&&sameDamage?old:
            {box:boxKey,order:orderKey,order_id:orderId,issued:false};
        state.damage_id=damageId;
        state.native_service=next.hit_history?.source==='native_hit_order_service'?next.hit_history:null;
        state.attacker=attacker;
        state.processed_predecessor=next.processed_predecessor??null;
        state.signed_delay_seconds=next.signed_delay_seconds;state.native_duration_seconds=next.native_duration_seconds;state.active_hitbox=next.active_hitbox;
        state.delay=seconds;threats.set(key,state);seen.add(key);
        if(next.hit_history?.already_hit_target){
            if(!state.history_logged){state.history_logged=true;stats.native_consumed_threats++;
                if(state.native_service)stats.native_service_exclusions++;
                observe('native_threat_already_processed',{attacker:attacker.toString(),row:fname(box.add(0x28).readU32()),
                    order:orderKey,order_id:orderId,delay_seconds:seconds,...next.hit_history});}
            continue;
        }
        const target=native.orderTarget(order),inRange=native.attackRange(attacker,b.pawn)!==0;
        state.target=target.toString();state.in_range=inRange;
        state.attack_state=attack.add(0xbf1).readU8();
        if(!state.logged||(!state.issued&&seconds<=INPUT_LEAD_SECONDS))state.comparison_prediction=native.incoming(b.pawn,attacker,1,0);
        // Keep the native range hint separate from actual hit eligibility.
        state.reason=!eq(target,b.pawn)?'native_order_targets_other':state.issued?'already_requested':seconds>INPUT_LEAD_SECONDS?'waiting_for_input_time':'ready';
        if(!state.logged){state.logged=true;observe('native_attack_candidate',{attacker:attacker.toString(),row:fname(box.add(0x28).readU32()),...state});}
        if(!eq(target,b.pawn))continue;
        if(!compatible(b,box,attacker,target)){stats.native_incompatible++;continue;}
        if(excludesNativeMiss(inRange,nativeSpatialQualification(b,attacker,attack,attackInterface,order,box,mirror,state,inRange)))continue;
        const root=attacker.add(0x190).readPointer();if(root.isNull())continue;
        const canDeflect=predictiveGuard(b,box,row,attacker,mirror,root.add(0x1e0));
        const types=nativeEvasionTypes(b,attacker,box,mirror,matrix),canAvoid=types.normal||types.dodge;
        const rawInput=guardInputState(b),evasion=evasionAction(types,rawInput);
        const evasionTime=evasionInputTimeReached(b,seconds,evasion);
        rawInput.deflect_covers_incoming=!!(canDeflect&&nativeDeflectCoversIncoming(b,seconds,rawInput));
        noteNativeIncoming(b,state,'native_attack_order',attacker,box,matrix,seconds,canDeflect&&b.defense.add(0x2a1).readU8()!==0,gauge,canAvoid,types.dodge,mirror);
        if(reserveOnly||pendingDodge)continue;
        if(!evasionTime&&!(allowEarlyGuard&&wanted.deflect&&canDeflect&&parryInputTimeReached(seconds,parryWindow)))continue;
        if(protectionStillPending(b,state,attacker,box,mirror,rawInput))continue;
        inputState=evasionState(rawInput,types);
        inputState=evasionState(tryNativeResponseCancel(b,inputState,canDeflect,canAvoid,attacker,box,mirror),types);
        inputState=evasionState(tryNativeRecoveryInput(b,inputState,canDeflect,canAvoid,attacker,box),types);
        if(inputState.deflect_covers_incoming===undefined)
            inputState.deflect_covers_incoming=!!(canDeflect&&nativeDeflectCoversIncoming(b,seconds,inputState));
        const canIssueParry=!!(allowEarlyGuard&&inputFrame&&!preparedGuard&&!state.issued&&parryWindow&&
            b.defense.add(0x2a3).readU8()!==2&&b.defense.add(0x1fc).readU8()===0&&
            canPrepareGuard(matrix,b.defense.add(0x2a1).readU8()!==0,inputState,seconds,parryWindow));
        const choice=dispatchablePredictionChoice(
            predictionResponseChoice(canDeflect,canAvoid,gauge?.pressure_percent??0,inputState),canIssueParry,canAvoid,inputState);
        if(choice.action===10&&!evasionInputTimeReached(b,seconds,inputState.native_evasion_action))continue;
        const eligibilityKey=JSON.stringify(inputState?[inputState.guard_available,inputState.parry_available,
            inputState.guard_interrupt,inputState.parry_interrupt,inputState.guard_interrupt_no_parry,
            inputState.avoid_available,inputState.native_guard_type,inputState.defense_success,
            inputState.move_interrupt,inputState.rush_available,choice.action,inputState.native_evasion_action,
            inputState.deflect_covers_incoming,types.types]:null);
        if(state.eligibility_key!==eligibilityKey){
            state.eligibility_key=eligibilityKey;
            if(choice.reuse_native_deflect)stats.native_deflect_reused++;
            observe('native_defense_availability',{attacker:attacker.toString(),row:fname(box.add(0x28).readU32()),
                delay_seconds:seconds,native_input_state:inputState,player_action:playerActionState(b),selected_action:choice.action===10?inputState.native_evasion_action:choice.action,native_evasion_types:types.types,
                native_guard_unavailable_fallback:choice.fallback,native_avoid_unavailable_fallback:choice.avoid_unavailable_fallback,
                reused_native_deflect:!!choice.reuse_native_deflect,
                native_parry_dispatch_handoff:!!choice.native_parry_dispatch_handoff,
                native_parry_dispatch_phase:choice.native_parry_dispatch_handoff?(allowEarlyGuard?'native_guard_not_schedulable':'native_guard_phase_unavailable'):null});
        }
        if(choice.action!==10&&!(choice.action===9&&allowEarlyGuard))continue;
        stats.predicted_attacks++;
        if(!candidate||seconds<candidate.seconds)candidate={action:choice.action===10?inputState.native_evasion_action:choice.action,evasion_types:types,source:'native_attack_order',qualification:'native_order_target_and_compatibility',attacker,box,mirror,seconds,state,row,matrix,canDeflect,inputState,fallback:choice.fallback,native_parry_dispatch_handoff:!!choice.native_parry_dispatch_handoff};
    }
    candidate=collectThrowables(b,gauge,candidate,seen,allowEarlyGuard,reserveOnly,parryWindow);
    for(const key of throwPreparationReceipts.keys())if(!throwSeen.has(key))throwPreparationReceipts.delete(key);
    for(const key of threats.keys())if(!seen.has(key))threats.delete(key);
    if(pendingDodge&&!pendingDodge.threat_current)finishPendingDodge('native_threat_ended');
    if(pendingDodge)return;
    if(candidate&&priorityScan?.priority)priorityScan.priority.defense_action=candidate.action;
    if(candidate?.action===9)prepareGuard(candidate,gauge);else requestAvoid(candidate,gauge);
}
function runPrediction(allowEarlyGuard,reserveOnly=false){
    if(active)return;
    const started=Date.now();
    const previousScan=priorityScan;priorityScan={priority:null};
    // Keep competing inputs deferred throughout native queries and requests.
    // Only an explicitly selected native cancel can expose its own action.
    try{predictDefense(allowEarlyGuard,reserveOnly);}catch(e){lastError=String(e);stats.errors++;event('prediction_error',{error:lastError});}
    finally{const reservation=priorityScan.priority;priorityScan=previousScan;publishInputPriority(reservation);
        const elapsed=Date.now()-started;stats.prediction_last_ms=elapsed;stats.prediction_max_ms=Math.max(stats.prediction_max_ms,elapsed);if(elapsed>4)stats.prediction_over_4ms++;}
}
function defenseIdentity(request){
    return [request.add(0xe4).readU64(),request.add(0x110+0x20).readPointer(),request.add(0x110+0x28).readU64(),
        request.add(0x3c9).readU8(),request.add(0x408).readU8()].join(':');
}
function auditNativeQueries(){
    const b=binding;if(!valid(b))throw Error('Waiting for native player binding');
    if(wanted.deflect||wanted.avoid)throw Error('Native query audit requires both assists OFF');
    const before={inputs:stats.input_requests,health:health(b),guard:b.defense.add(0x2a3).readU8()},rows=new Map();
    let sources=0,compatibleCount=0,queryCount=0;
    for(const entry of physicalSources.values()){
        if(entry.kind!=='throwable')continue;
        try{if(identity(entry.p)!==entry.id)continue;}catch(_){continue;}
        const hc=entry.p.add(0x518).readPointer();if(hc.isNull())continue;
        const box=hc.add(0x250);
        if(box.add(0x20).readPointer().isNull()&&box.add(0x50).readPointer().isNull())continue;
        const row=native.getRow(box,1);if(row.isNull())continue;
        sources++;
        if(compatible(b,box,entry.p,b.pawn))compatibleCount++;
        const window=throwableWindow(entry.p);queryCount++;
        rows.set(row.toString(),{name:fname(box.add(0x28).readU32()),matrix:row.add(0x234).readU32(),native_window:window});
    }
    // Native virtual availability is read from this player's actual class.
    const availability={parry:actionAvailable(b,9),avoid:actionAvailable(b,10)};
    const after={inputs:stats.input_requests,health:health(b),guard:b.defense.add(0x2a3).readU8()};
    lastAudit={time_ms:Date.now(),source_scan_complete:sourceScanDone,sources,compatible_sources:compatibleCount,
        native_window_queries:queryCount,rows:[...rows.values()],availability,before,after,
        input_requests_sent:after.inputs-before.inputs,gameplay_verified:false};
    observe('native_query_audit',lastAudit);return lastAudit;
}
function enterHit(ctx,args,phase){
    ctx.scope=null;ctx.defenseTicket=null;const b=binding;
    try{
        if(stopping||active||!gameThread()||!valid(b))return;
        if(phase==='filter'?!eq(args[0],b.defense):!eq(args[0].add(0xb0).readPointer(),b.pawn))return;
        stats.hit_candidates++;if(!wanted.deflect&&!wanted.avoid)return;
        if(b.defense.add(0x500).readU8()||b.defense.add(0x503).readU8())throw Error('Native cheat flags active; input-only candidate suspended');
        const hit=args[1],request=args[2],ticketKey=request.toString();
        if(phase==='filter'){
            defenseTickets.set(ticketKey,{frame:gameFrame,id:defenseIdentity(request)});
            ctx.defenseTicket={key:ticketKey,result:args[3],b,hit,request,check_serial:nativeAvoidCheckSerial};
        }else{
            const ticket=defenseTickets.get(ticketKey);defenseTickets.delete(ticketKey);
            if(!ticket||ticket.frame!==gameFrame||ticket.id!==defenseIdentity(request)){
                stats.non_defense_impacts_ignored++;return;
            }
        }
        const row=native.getRow(request.add(0x110),1);if(row.isNull())return;
        const gauge=updateStructure(b),qualification=qualify(b,hit,request,row);
        const aboveThreshold=wanted.deflect&&wanted.avoidAll&&settings.structure_threshold_enabled!==false&&gauge&&gauge.pressure_percent>=settings.structure_threshold;
        const types=nativeEvasionTypes(b,weak(request.add(0xe4)),request.add(0x110),request.add(0x3e4).readU8(),row.add(0x234).readU32());
        const inputState=evasionState(guardInputState(b),types),canAvoid=types.normal||types.dodge;
        if(phase==='filter'&&wanted.avoid&&canAvoid){
            const window=queryAvoidWindow(b,weak(request.add(0xe4)),request.add(0x110),request.add(0x3e4).readU8());
            ctx.defenseTicket.window_query=window;
            inputState.avoid_window_matches=window.candidate;
            inputState.avoid_window_qualified=window.dismissal_allowed&&eq(weak(hit.add(0x74)),b.pawn.add(0x1340).readPointer());
        }
        if(ctx.defenseTicket)ctx.defenseTicket.input_state=inputState;
        // Reaching GenerateImpact proves the original FilterHit did not dismiss
        // this contact. Starting an avoid animation here is too late. If F6 is
        // enabled and the actual request permits it, offer native Parry input;
        // the original ability may still refuse. Never change the hit result.
        const choice=responseChoice(qualification==='qualified',canAvoid&&(phase==='filter'||!wanted.deflect),
            gauge?.pressure_percent??0,inputState),action=choice.action;
        if(action===10){if(phase!=='filter')return;if(wanted.deflect)stats.avoid_fallback++;}
        else if(action===9){if(phase!=='generate')return;if(wanted.avoid)stats.guard_preferred++;}
        else{stats.guard_ineligible++;observe('native_no_response',{hit:describeHit(request),qualification,native_input_state:inputState});return;}
        const s={b,action,phase,hitRequest:request,owned:false,stack:NIL,defenseResult:phase==='filter'?args[3]:NIL,request:{action:action===9?'Parry':'Avoid',qualification,
            native_input_state:inputState,native_guard_unavailable_fallback:choice.fallback,
            native_avoid_unavailable_fallback:choice.avoid_unavailable_fallback,
            after_native_avoid_filter:phase==='generate'&&wanted.avoid&&!!aboveThreshold,
            pressure_percent:gauge?.pressure_percent,threshold:settings.structure_threshold,above_threshold:!!aboveThreshold,
            matrix:row.add(0x234).readU32(),guard_before:b.defense.add(0x2a3).readU8(),queued:false,activated:false}};
        // Optional diagnostics must never prevent an otherwise valid input request.
        try{s.request.hit=describeHit(request);}catch(_){s.request.hit={unavailable:true};}
        ctx.scope=s;active++;
        if(action===10){
            // This contact stage is too late to begin an animation. Only observe
            // the original window established by the earlier native input request.
            const attacker=weak(request.add(0xe4)),window=ctx.defenseTicket.window_query;
            s.request.request_path='observe_native_window_at_contact';
            s.request.matching_window=!!window?.candidate;
            s.request.native_window_qualified=!!inputState.avoid_window_qualified;
            s.request.window_query=window??null;
            if(!s.request.matching_window)stats.missing_native_avoid_windows++;
            s.request.avoid_type=window?.type??8;s.request.avoid_state=avoidState(b);
            const item=weak(request.add(0xec));
            if(!item.isNull())s.request.prediction=threats.get('throw:'+identity(item))??null;
            if(!s.request.prediction&&!attacker.isNull())s.request.prediction=threats.get(identity(attacker))??null;
        }else{submit(s);if(s.request.after_native_avoid_filter&&s.request.guard_after===2)stats.native_contact_guard_fallbacks++;}
        lastRequest=s.request;
    }catch(e){lastError=String(e);stats.errors++;event('input_error',{error:lastError});}
}
function leaveHit(ctx){
    if(ctx.defenseTicket){
        if(ctx.defenseTicket.result.add(3).readU8())defenseTickets.delete(ctx.defenseTicket.key);
        try{recordContact(ctx.defenseTicket);}catch(e){lastError=String(e);stats.errors++;}
    }
    const s=ctx.scope;if(!s)return;
    try{
        if(!s.defenseResult.isNull())s.request.dismissed=s.defenseResult.add(3).readU8()!==0;
        if(s.request.dismissed)stats.dismissed_hits++;
        lastRequest=s.request;observe('native_input',s.request);
    }catch(e){lastError=String(e);stats.errors++;}
    finally{try{release(s);}catch(e){lastError=String(e);stats.errors++;}active--;}
}
function bytes(address,hex){
    const expected=hex.split(' ').map(v=>v==='??'?-1:parseInt(v,16)),actual=new Uint8Array(address.readByteArray(expected.length));
    if(expected.some((v,i)=>v!==-1&&v!==actual[i]))throw Error('Function signature mismatch at '+address);
}
// Map only section-relative addresses whose full native contract is checked below.
// A different store, file timestamp or section base is not itself a combat ABI change.
const BASE_IMAGE={timestamp:0x68409ab0,size:103370752,sections:{
    '.text':{rva:0x1000,size:0x424a10f,flags:0x20000000},
    '.rdata':{rva:0x424c000,size:0x1520dbe,flags:0x40000000},
    '.data':{rva:0x576d000,size:0x5a034c,flags:0x80000000}}};
// Epic Games Store build of the same game version (Sifu-Win64-Shipping.exe, TimeDateStamp 0x68400cb9).
// Its code is shifted piecewise (not by one delta), so every Steam-baseline RVA is mapped explicitly.
// Each function entry is still checked against its signature below; only store-specific rel32 bytes are wildcarded.
const EPIC_IMAGE={timestamp:0x68400cb9,size:105754624,
    signatures:{
        directionFunction:'48 83 ec 28 48 8b 05 ?? ?? ?? ?? 48 85 c0 75 1a',
        getASM:'40 53 48 83 ec 20 48 83 c1 08 e8 ?? ?? ?? ?? 48',
        multiplyTransform:'48 83 ec 28 41 0f 10 58 10 0f 57 d2 0f 28 05 ??',
        notifyCanTrigger:'48 83 ec 28 4c 8b c2 48 83 c1 38 b2 01 e8 ?? ??',
        notifyStacked:'4c 8b dc 56 48 81 ec 90 00 00 00 48 8b 05 ?? ??',
        notifyTriggerTime:'e9 ?? ?? ?? ?? cc cc cc',
        orderTarget:'48 8b 49 48 48 83 c1 08 e9 ?? ?? ?? ?? cc cc cc',
        playerActionChanged:'48 81 c1 f8 00 00 00 33 d2 e9 ?? ?? ?? ?? cc cc',
        rotatorQuat:'48 83 ec 38 0f 28 2d ?? ?? ?? ?? f3 0f 10 51 08',
        runningActionOrders:'48 81 c1 48 02 00 00 e9 ?? ?? ?? ?? cc cc cc cc',
        targetables:'48 8b 05 ?? ?? ?? ?? 48 83 e8 80 c3 cc cc cc cc',
        throwNotifyClass:'4c 8b dc 48 81 ec 88 00 00 00 48 8b 05 ?? ?? ??'},
    rva:new Map([
    [0x85ba00,0x85f3a0],
    [0x9fc510,0xbc3730],
    [0xa1b6a0,0xbe21a0],
    [0xa42730,0xc086e0],
    [0xa4f6e0,0xc150b0],
    [0xa6a2e0,0xc2f6a0],
    [0xa7fd60,0xc44ec0],
    [0xde36a0,0xfa6af0],
    [0x11c92f0,0x138c740],
    [0x15aee40,0x1770760],
    [0x16902e0,0x1850c10],
    [0x1692930,0x1853250],
    [0x16e02e0,0x18a0c00],
    [0x1722290,0x18e2b00],
    [0x1725ea0,0x18e6710],
    [0x173bc00,0x18fc3f0],
    [0x173f220,0x18ffa10],
    [0x1749200,0x19099f0],
    [0x175f1f0,0x191f9e0],
    [0x17671a0,0x1927990],
    [0x1767c60,0x1928450],
    [0x176a680,0x192ae70],
    [0x176fd20,0x1930510],
    [0x178f820,0x1950000],
    [0x178fab0,0x1950290],
    [0x1791770,0x1951f50],
    [0x1795d80,0x1956560],
    [0x1797810,0x1957ff0],
    [0x1797f70,0x1958750],
    [0x1799210,0x19599f0],
    [0x1799b80,0x195a360],
    [0x179bf40,0x195c720],
    [0x17a6270,0x1966a50],
    [0x17b1bb0,0x1972390],
    [0x17b7c40,0x1978420],
    [0x17b7ee0,0x19786c0],
    [0x17bd7a0,0x197df80],
    [0x17bf400,0x197fbe0],
    [0x17c2760,0x1982f40],
    [0x17e1310,0x19a1af0],
    [0x17f45a0,0x19b4d80],
    [0x17f7310,0x19b7af0],
    [0x17fb100,0x19bb8e0],
    [0x17fdb80,0x19be360],
    [0x18024e0,0x19c2cc0],
    [0x1809040,0x19c9820],
    [0x1809d90,0x19ca570],
    [0x180f1f0,0x19cf9d0],
    [0x1836370,0x19f6900],
    [0x183d550,0x19fdae0],
    [0x1842060,0x1a025f0],
    [0x184c570,0x1a0cb00],
    [0x1886cf0,0x1a46d90],
    [0x188bfa0,0x1a4c040],
    [0x1892580,0x1a52620],
    [0x1892740,0x1a527e0],
    [0x189a710,0x1a5a610],
    [0x189c9e0,0x1a5c8e0],
    [0x189d100,0x1a5d000],
    [0x189d720,0x1a5d620],
    [0x189e3b0,0x1a5e2b0],
    [0x189fec0,0x1a5fdc0],
    [0x18a2be0,0x1a62ae0],
    [0x18a35f0,0x1a634f0],
    [0x18a3c10,0x1a63b10],
    [0x18a5be0,0x1a65ae0],
    [0x18bc200,0x1a7bfd0],
    [0x18bc700,0x1a7c4d0],
    [0x18bd410,0x1a7d1e0],
    [0x18bd940,0x1a7d710],
    [0x18c6850,0x1a86620],
    [0x18dd1d0,0x1a9cfa0],
    [0x1907940,0x1ac7710],
    [0x19136a0,0x1ad3470],
    [0x1914140,0x1ad3f10],
    [0x1916e90,0x1ad6c60],
    [0x1917420,0x1ad71f0],
    [0x193ba00,0x1afb7a0],
    [0x19441b0,0x1b03f50],
    [0x19462c0,0x1b06060],
    [0x19c4d00,0x1b846f0],
    [0x19cb190,0x1b8ab80],
    [0x19d4b50,0x1b94540],
    [0x19d84d0,0x1b97ec0],
    [0x19def10,0x1b9e900],
    [0x19e3150,0x1ba2b40],
    [0x19e3450,0x1ba2e40],
    [0x1a60f80,0x1c20810],
    [0x1b67ba0,0x1d273c0],
    [0x1b6aef0,0x1d2a710],
    [0x1bd5870,0x1d94b90],
    [0x1c45660,0x1e04930],
    [0x1ea9860,0x20679d0],
    [0x31bbaf0,0x33760d0],
    [0x325dfe0,0x34185c0],
    [0x325e850,0x3418e30],
    [0x3335c10,0x34efe30],
    [0x3837600,0x39f1200],
    [0x4304568,0x44f6348],
    [0x4696c00,0x48881b0],
    [0x46b8ff8,0x48aa4c8],
    [0x5b2e970,0x5d52ab0],
    [0x5b4dac0,0x5d71c00],
    [0x5b66060,0x5d8a1a0],
    [0x5c9c8a8,0x5ec09e8]])};
function epicProfileMapper(){
    return rva=>{
        const target=EPIC_IMAGE.rva.get(rva);
        if(target===undefined)throw Error('unmapped Epic native RVA '+rva.toString(16));
        return main.base.add(target);
    };
}
function readImageLayout(){
    const b=main.base,peOffset=b.add(0x3c).readU32();
    if(b.readU16()!==0x5a4d||peOffset<0x40||peOffset>0x1000)throw Error('invalid MZ header');
    const nt=b.add(peOffset),file=nt.add(4),optional=nt.add(24);
    if(nt.readU32()!==0x4550||file.readU16()!==0x8664||optional.readU16()!==0x20b)
        throw Error('not a 64-bit Sifu PE image');
    const count=file.add(2).readU16(),optionalSize=file.add(16).readU16();
    const size=optional.add(56).readU32();
    if(count<3||count>32||optionalSize<112||optionalSize>512||size<0x100000||size>main.size)
        throw Error('invalid PE section layout');
    const sections=new Map(),first=optional.add(optionalSize);
    for(let i=0;i<count;i++){
        const h=first.add(i*40),nameBytes=new Uint8Array(h.readByteArray(8));
        let name='';for(const byte of nameBytes){if(byte===0)break;
            if(byte<0x20||byte>0x7e)throw Error('invalid PE section name');
            name+=String.fromCharCode(byte);}
        const virtualSize=h.add(8).readU32(),rva=h.add(12).readU32(),flags=h.add(36).readU32();
        if(!name||!virtualSize||rva>=size||virtualSize>size-rva||sections.has(name))throw Error('invalid PE section '+name);
        sections.set(name,{rva,size:virtualSize,flags});
    }
    for(const [name,baseSection]of Object.entries(BASE_IMAGE.sections)){
        const target=sections.get(name);
        if(!target||!(target.flags&baseSection.flags))throw Error('missing native section '+name);
    }
    return {timestamp:file.add(4).readU32(),size,sections};
}
function nativeProfileMapper(image,textDelta=0){
    return rva=>{
        const entry=Object.entries(BASE_IMAGE.sections).find(([,section])=>rva>=section.rva&&rva<section.rva+section.size);
        if(!entry)throw Error('unmapped native RVA '+rva.toString(16));
        const [name,baseSection]=entry,target=image.sections.get(name);
        const relative=rva-baseSection.rva+(name==='.text'?textDelta:0);
        if(relative<0||relative>=target.size)throw Error('native RVA exceeds '+name);
        return main.base.add(target.rva+relative);
    };
}
function sameSignature(address,signature){try{bytes(address,signature);return true;}catch(_){return false;}}
function findTextDelta(image,funcs,map){
    // All anchors are unique in the verified baseline image. A new image must
    // independently locate every anchor and agree on one section-relative shift.
    const anchors=['filter','guardProcess','applyImpact','tick'];
    const textSection=image.sections.get('.text'),start=main.base.add(textSection.rva),end=start.add(textSection.size);
    const ranges=main.enumerateRanges('r-x');let delta=null;
    for(const name of anchors){
        const signature=funcs[name][1],found=[];
        for(const range of ranges){
            const lo=range.base.compare(start)<0?start:range.base;
            const hi=range.base.add(range.size).compare(end)>0?end:range.base.add(range.size);
            if(hi.compare(lo)<=0)continue;
            for(const hit of Memory.scanSync(lo,hi.sub(lo).toUInt32(),signature))found.push(hit.address);
        }
        if(found.length!==1)throw Error(name+' native anchor has '+found.length+' matches');
        const shift=found[0].sub(map(funcs[name][0])).toInt32();
        if(delta===null)delta=shift;
        else if(delta!==shift)throw Error('native anchors disagree on code layout');
    }
    return delta??0;
}
const SUPPORTED_MAIN_MODULES=new Set(['sifu-win64-shipping.exe','sifu-wingdk-shipping.exe']);
function isSupportedMainModule(name,options){
    const normalized=String(name).toLowerCase();
    if(SUPPORTED_MAIN_MODULES.has(normalized))return true;
    const selected=options&&typeof options.selected_executable_name==='string'
        ?options.selected_executable_name.toLowerCase():'';
    return !!selected&&!/[\\/:]/.test(selected)&&selected===normalized;
}
function hasLegacyDefenseModule(modules){return modules.some(m=>/NyxeonSifuDefense/i.test(m.name));}
function validateNativeFunctionTargets(profiles,funcs){
    for(const [name,[,signature]]of Object.entries(funcs))bytes(profiles[name],signature);
}
function configure(options){
    if(!isSupportedMainModule(main.name,options))throw Error('Native-input candidate requires supported Sifu');
    if(hasLegacyDefenseModule(Process.enumerateModules()))throw Error('OLD_MOD_LOADED');
    let image;try{image=readImageLayout();}catch(e){throw Error('UNSUPPORTED_GAME_BINARY: module='+main.name+'; '+e.message);}
    const b=main.base;
    const p={};
    const funcs={
        tick:[0x3335c10,'44 88 44 24 18 55 56 41 54 41 57 48 8d 6c 24 c1'],
        filter:[0x1797810,'48 8b c4 48 89 50 10 48 89 48 08 55 57 41 55 48'],
        generate:[0x189a710,'4c 89 44 24 18 48 89 54 24 10 55 53 57 41 55 41'],
        filterImpact:[0x1797f70,'40 55 53 57 41 54 41 55 41 56 48 8d ac 24 08 db'],
        characterDamage:[0x18a2be0,'40 55 53 57 41 57 48 8d ac 24 18 ff ff ff 48 81'],
        ignoredInput:[0x183d550,'8b 81 a8 04 00 00 44 0f b6 da 3b 81 d4 04 00 00'],
        available:[0x17e1310,'48 89 5c 24 10 48 89 6c 24 18 48 89 74 24 20 57'],
        canActivate:[0x19cb190,'48 8b c4 55 53 56 41 54 41 56 48 8b ec 48 83 ec'],
        findAvoid:[0x1799210,'48 83 ec 58 33 c0 48 89 44 24 30 48 89 44 24 28'],
        activeAvoid:[0x1799b80,'44 88 4c 24 20 4c 89 44 24 18 48 89 54 24 10 53'],
        avoidDismisses:[0x1795d80,'48 8b c4 4c 89 48 20 88 50 10 48 89 48 08 55 56'],
        avoidTypeMatches:[0x1767c60,'48 8b c4 55 57 41 55 41 56 48 8d 68 b1 48 81 ec'],
        tryActivate:[0x19e3450,'48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 20 49'],
        pushAvoidWindow:[0x17a6270,'48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 57'],
        detectionTick:[0x19e3150,'48 89 5c 24 20 56 57 41 57 48 83 ec 30 0f 29 74'],
        targetables:[0x1692930,'48 8b 05 a9 b5 40 04 48 83 e8 80 c3 cc cc cc cc'],
        incoming:[0x17f7310,'44 88 44 24 18 48 89 54 24 10 53 55 41 55 41 57'],
        nextHitbox:[0x176a680,'48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 57'],
        attackInterface:[0x175f1f0,'40 53 48 83 ec 40 44 88 44 24 28 4c 8d 4c 24 50'],
        orderTarget:[0x193ba00,'48 8b 49 48 48 83 c1 08 e9 e3 61 57 00 cc cc cc'],
        attackRange:[0x17f45a0,'48 89 5c 24 08 57 48 83 ec 40 48 8b d9 48 8b fa'],
        orderTimeScale:[0x1725ea0,'48 8b c4 55 48 83 ec 50 0f 29 70 e8 40 32 ed f3'],
        strikeWindow:[0x1722290,'48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 30 33'],
        throwableTime:[0x18c6850,'48 89 5c 24 10 57 48 83 ec 50 48 8b f9 0f 29 74'],
        throwableTick:[0x18dd1d0,'48 89 5c 24 20 57 48 81 ec c0 00 00 00 0f 29 bc'],
        throwAtTarget:[0x18bd410,'48 89 74 24 10 48 89 7c 24 18 55 41 56 41 57 48'],
        throwFreely:[0x18bd940,'40 55 53 56 57 41 56 48 8d 6c 24 c9 48 81 ec c0'],
        runningActionOrders:[0x1916e90,'48 81 c1 48 02 00 00 e9 64 7e 02 00 cc cc cc cc'],
        releaseOrderRef:[0x85ba00,'40 53 48 83 ec 20 48 8b 59 08 48 85 db 74 38 48'],
        throwNotifyClass:[0x1b6aef0,'4c 8b dc 48 81 ec 88 00 00 00 48 8b 05 b7 c6 f4'],
        notifyCanTrigger:[0x173f220,'48 83 ec 28 4c 8b c2 48 83 c1 38 b2 01 e8 fe f8'],
        mirrorAvoidType:[0x19d4b50,'84 d2 74 17 80 f9 02 75 03 b0 03 c3 80 f9 03 0f'],
        directionFunction:[0x3837600,'48 83 ec 28 48 8b 05 1d d1 46 02 48 85 c0 75 1a'],
        cameraInputVector:[0x17b1bb0,'40 53 48 83 ec 30 0f 10 81 40 08 00 00 4c 8d 4c'],
        movementCardinal:[0xa42730,'48 8b c4 48 81 ec a8 00 00 00 f2 0f 10 09 f2 0f'],
        avoidDBDismiss:[0x176fd20,'48 8b 89 b8 01 00 00 48 85 c9 74 0e 0f b6 44 24'],
        findThrowNotify:[0x9fc510,'48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 48'],
        throwHitbox:[0x1b67ba0,'40 55 53 56 57 41 56 48 8d ac 24 30 fe ff ff 48'],
        usedMovable:[0x17fb100,'48 89 5c 24 08 57 48 83 ec 20 48 8b f9 0f b6 da'],
        useMovableOrder:[0x173bc00,'48 89 5c 24 08 57 48 83 ec 20 48 8b 01 48 8b f9'],
        hitboxDataDtor:[0xde36a0,'48 89 5c 24 08 57 48 83 ec 20 48 8b d9 c7 81 20'],
        notifyTriggerTime:[0xa1b6a0,'e9 9b 1c 75 02 cc cc cc'],
        setupThrow:[0x18bc700,'48 89 5c 24 10 48 89 74 24 18 48 89 7c 24 20 41'],
        throwState:[0x18bc200,'48 8b c4 53 57 41 56 48 81 ec 90 00 00 00 0f b6'],
        compatible:[0x17c2760,'40 53 55 41 57 48 83 ec 40 41 c6 01 01 49 8b d9'],
        requestCtor:[0x16e02e0,'48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 57'],
        requestDtor:[0x11c92f0,'40 53 48 83 ec 20 48 8b d9 48 8b 89 f8 03 00 00'],
        assignWeak:[0x1ea9860,'40 53 48 83 ec 20 48 8b d9 48 85 d2 74 1a 8b 52'],
        maxStructure:[0x178fab0,'40 53 48 83 ec 20 48 8b d9 b1 01'],
        guardDB:[0x178f820,'48 89 5c 24 10 57 48 83 ec 20 48 63 81 08 02 00'],
        tryMoveInterrupt:[0x180f1f0,'48 89 5c 24 08 57 48 83 ec 30 48 8b 01 48 8b fa'],
        getASM:[0x16902e0,'40 53 48 83 ec 20 48 83 c1 08 e8 01 19 82 00 48'],
        rushProcess:[0x1809d90,'40 53 55 56 57 41 55 41 56 41 57 48 81 ec 90 00'],
        dodgeProcess:[0x1809040,'4c 89 44 24 18 55 53 57 41 54 41 55 41 56 41 57'],
        actionVector:[0x189c9e0,'48 89 5c 24 18 55 57 41 56 48 83 ec 20 f3 0f 10'],
        abilityActionVector:[0x19c4d00,'48 89 5c 24 08 48 89 74 24 18 57 48 83 ec 20 f3'],
        avoidAnimations:[0x1a60f80,'48 89 5c 24 10 55 56 57 41 54 41 55 41 56 41 57'],
        stateInStack:[0xa7fd60,'48 8b 81 a0 00 00 00 48 63 89 a8 00 00 00 4c 8d'],
        playerActionChanged:[0x19d84d0,'48 81 c1 f8 00 00 00 33 d2 e9 22 2b f0 fe cc cc'],
        handleAction:[0x189fec0,'48 8b c4 44 88 48 20 4c 89 40 18 48 89 48 08 55'],
        notifyStacked:[0x18a5be0,'4c 8b dc 56 48 81 ec 90 00 00 00 48 8b 05 86 3e'],
        consume:[0x1892740,'48 89 6c 24 20 56 48 83 ec 40 48 8b f1 41 0f b6'],
        consumeMany:[0x1892580,'48 8b c4 55 56 41 54 41 57 48 83 ec 48 4c 8b 3a'],
        guardProcess:[0x184c570,'40 55 53 56 57 41 56 41 57 48 8d ac 24 78 fd ff'],
        abilityProcess:[0x19def10,'48 89 5c 24 10 48 89 6c 24 18 56 57 41 56 48 83'],
        getPad:[0x188bfa0,'40 53 48 83 ec 20 48 8b d9 48 85 c9 74 76 48 89'],
        bestAction:[0x18a35f0,'48 8b c4 48 89 58 10 48 89 68 18 48 89 78 20 41'],
        bestActions:[0x189d720,'48 85 c9 0f 84 b5 01 00 00 48 89 5c 24 18 57 48'],
        actionsOnTop:[0x189d100,'40 55 41 56 41 57 48 8d 6c 24 b9 48 81 ec 90 00'],
        getInputCondition:[0x189e3b0,'48 89 5c 24 10 56 48 83 ec 20 0f b6 f2 48 8b d9'],
        actorAlreadyHit:[0x17671a0,'40 56 48 83 ec 20 48 63 41 08 45 33 d2 48 8b f2'],
        orderRunning:[0x1907940,'48 89 5c 24 10 56 48 83 ec 50 44 88 44 24 20 4c'],
        orderPendingCancel:[0x19441b0,'48 63 81 c0 00 00 00 4c 8b 81 b8 00 00 00'],
        rangeContains:[0x15aee40,'0f b6 01 f3 0f 11 4c 24 0c c6 44 24 08 01 3c 02'],
        orderNext:[0x1914140,'48 89 5c 24 10 55 56 57 41 54 41 55 41 56 41 57'],
        hitTransform:[0x1917420,'40 55 53 56 57 41 54 41 56 41 57 48 8d ac 24 80'],
        ratioFromFrame:[0x1749200,'40 53 48 83 ec 30 48 8d 59 24 0f 29 74 24 20 48'],
        collisionQueryCtor:[0x31bbaf0,'48 89 5c 24 20 55 48 83 ec 20 48 8b 6c 24 50 33'],
        shapeDetect:[0x17b7c40,'40 55 53 56 57 41 54 41 55 41 56 41 57 48 8d 6c'],
        lineDetect:[0x17b7ee0,'4c 8b dc 53 55 56 57 41 56 48 81 ec f0 00 00 00'],
        projectileDelta:[0x325dfe0,'48 89 5c 24 08 57 48 83 ec 50 41 8b 40 08 49 8b'],
        projectileVelocity:[0x325e850,'48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 50 48'],
        hitboxTransform:[0x179bf40,'0f 28 81 d0 01 00 00 48 8b c2 0f 28 89 e0 01 00'],
        collisionQueryCopy:[0xa6a2e0,'48 89 5c 24 08 48 89 6c 24 10 48 89 74 24 18 57'],
        rotatorQuat:[0x1c45660,'48 83 ec 38 0f 28 2d 55 df eb 03 f3 0f 10 51 08'],
        multiplyTransform:[0xa4f6e0,'48 83 ec 28 41 0f 10 58 10 0f 57 d2 0f 28 05 0d'],
        free:[0x1bd5870,'48 85 c9 74 2e 53 48 83 ec 20 48 8b d9 48 8b 0d'],
        guardDefense:[0x1842060,'40 55 53 56 41 55 41 56 48 8d ac 24 e0 e2 ff ff'],
        avoidActivate:[0x18024e0,'48 89 5c 24 10 55 56 57 41 54 41 55 41 56 41 57'],
        getRow:[0x17bf400,'40 53 48 83 ec 20 48 8b d9 84 d2 74 13 80 b9 90'],
        deflectImpact:[0x17bd7a0,'48 83 ec 28 b2 01 e8 55 1c 00 00 48 05 f8 00 00'],
        guardWillBreak:[0x1791770,'48 89 5c 24 08 48 89 74 24 10 57 48 83 ec 30 48'],
        fromBack:[0x18a3c10,'48 89 5c 24 10 48 89 74 24 18 48 89 7c 24 20 55'],
        getTarget:[0x17fdb80,'48 8b 89 08 13 00 00 48 85 c9 74 0c 48 81 c1 b4'],
        applyImpact:[0x1886cf0,'40 55 53 57 41 55 41 56 41 57 48 8d ac 24 d8 f4']};
    try{
        const epicImage=image.timestamp===EPIC_IMAGE.timestamp&&image.size===EPIC_IMAGE.size;
        if(epicImage)for(const [name,signature]of Object.entries(EPIC_IMAGE.signatures))funcs[name][1]=signature;
        const initialMap=epicImage?epicProfileMapper():nativeProfileMapper(image);
        const exactImage=image.timestamp===BASE_IMAGE.timestamp&&image.size===BASE_IMAGE.size;
        const atMappedRvas=Object.values(funcs).every(([rva,signature])=>sameSignature(initialMap(rva),signature));
        if(exactImage&&!atMappedRvas)throw Error('verified image has modified native code');
        if(epicImage&&!atMappedRvas)throw Error('Epic image has modified native code');
        const textDelta=atMappedRvas?0:findTextDelta(image,funcs,initialMap);
        const map=epicImage?initialMap:nativeProfileMapper(image,textDelta);
        for(const [name,[rva]]of Object.entries(funcs))p[name]=map(rva);
        validateNativeFunctionTargets(p,funcs);
        p.hitServiceVtable=map(0x46b8ff8);
        p.gameplayContextVtable=map(0x4304568);
        const orderVtable=map(0x4696c00);p.orderVtable=orderVtable;
        if(!eq(orderVtable.add(0x100).readPointer(),map(0x19136a0))||
            !eq(orderVtable.add(0xe8).readPointer(),map(0x1836370)))throw Error('native order query slots changed');
        if(!eq(p.hitServiceVtable.readPointer(),map(0x19462c0)))throw Error('native hit service layout mismatch');
        p.world=map(0x5c9c8a8);p.names=map(0x5b4dac0);p.objects=map(0x5b66060);p.thread=map(0x5b2e970);
        const objectCount=p.objects.add(0x24).readS32();
        if(objectCount<1||objectCount>5000000||p.objects.add(0x10).readPointer().isNull()||
            p.names.add(0x10).readPointer().isNull()||p.thread.readU32()===0)
            throw Error('native object/name/thread globals changed');
        p.build=exactImage?'18739835':'compatible-native-layout';
        p.compatibility=exactImage?'verified-build':'validated-layout';
        p.image={timestamp:image.timestamp,size:image.size,text_delta:textDelta,validated_functions:Object.keys(funcs).length,store:epicImage?'epic':'steam'};
        return p;
    }catch(e){throw Error('UNSUPPORTED_GAME_BINARY: module='+main.name+'; timestamp=0x'+image.timestamp.toString(16)+'; image_size='+image.size+'; validation='+String(e.message||e));}
}
function snapshot(){
    const b=binding,ready=valid(b);let raw={},guard={};
    if(ready)try{
        raw={avoid:b.defense.add(0x500).readU8(),deflect:b.defense.add(0x503).readU8(),guard:b.defense.add(0x2a3).readU8(),
            structure_remaining:b.defense.add(0x160).readFloat(),structure_max:b.defense.add(0x238).readFloat()};
        guard={duration:b.guard.add(0xb40).readFloat(),success:b.guard.add(0xb46).readU8(),initial:b.guard.add(0xb47).readU8(),
            hit_delegate:b.guard.add(0xb28).readU64().toString()};
    }catch(_){}
    return {agent_version:AGENT_VERSION,agent_revision:AGENT_REVISION,deflect_mode:'native-input-request',pid:Process.id,build:profile.build,
        compatibility:profile.compatibility,image:profile.image,attached:!stopping,
        ready,native_input_ready:ready&&!stopping,wanted:{deflect:wanted.deflect,avoid:wanted.avoidAll,grab_only:wanted.grabOnly},user_wanted:{...userWanted},
        grab_dodge:{enabled:grabDodge.enabled},
        extras:extrasSnapshot(),replay:replaySnapshot(),login_popup:loginPopupSnapshot(),bodies:corpseSnapshot(),
        hack:{attack_speed:hack.attack_speed,no_whiff_slowdown:hack.no_whiff_slowdown,speed_available:hack.speed_available,
            whiff_available:hack.whiff_available,whiff_cancelled:hack.whiff_cancelled,speed_orders:hack.speed_orders,
            deflect_when_hit:hack.deflect_when_hit,deflect_all:hack.deflect_all,deflect_available:hack.deflect_available,
            deflected_hits:hack.deflected_hits,full_deflects:hack.full_deflects,
            enemy_praise:hack.enemy_praise,praise_available:hack.praise_available,praise_played:hack.praise_played,praise_skipped:hack.praise_skipped,error:hack.error},
        modifiers:modSnapshot(),
        guard_pause:{enabled:guardPause.enabled,held:guardPause.held,key:guardPause.key,pad:guardPause.pad,held_guard:guardPause.heldGuard,
            dodge_enabled:guardPause.dodgeEnabled,dodge_key:guardPause.dodgeKey,dodge_pad:guardPause.dodgePad,held_dodge:guardPause.heldDodge},settings:{...settings},structure:ready?b.gauge??null:null,
        defense_mode:ready?preferredMode(b.gauge?.pressure_percent??0):'waiting',raw,guard,health:ready?health(b):null,active,
        avoid_state:ready?avoidState(b):null,
        dodge_input:pendingDodge?pendingDodge.request:null,
        input_priority:inputPrioritySnapshot(),
        activation_receipt:activationTrace?{calls:activationTrace.data.add(20).readU32(),last_result:activationTrace.data.add(24).readU32()!==0}:null,
        coverage:{source_scan_complete:sourceScanDone,source_scan_index:sourceScanIndex,sources:physicalSources.size,
            sources_supported:['native_attack_order','native_throwable','native_free_projectile','native_throw_order'],contact_guard_requires_original_filter:true,
            early_input_phase:'before_native_ability_processing',early_guard_requires_native_omnidirectional:true},
        native_audit:lastAudit,
        last_request:lastRequest,last_impact:lastImpact,last_defense:lastDefense,last_damage:lastDamage,last_contact:lastContact,stats:{...stats},detail:lastError};
}
async function cleanup(){
    stopping=true;userWanted={deflect:false,avoid:false};if(inputPriority)inputPriority.data.add(40).writeU32(0);
    if(avoidDirection)avoidDirection.data.add(20).writeU32(0);
    while(active!==0||inputFrame!==null||pendingDodge!==null)await new Promise(done=>setTimeout(done,10));
    if(preparedGuard)finishPreparedGuard();
    if(pendingAudit){clearTimeout(pendingAudit.timer);pendingAudit.reject(Error('Agent stopping'));pendingAudit=null;}
    if(activationTrace){Interceptor.revert(profile.tryActivate);Interceptor.flush();
        while(activationTrace.data.add(16).readS32()!==0)await new Promise(done=>setTimeout(done,10));}
    if(avoidDirection){Interceptor.revert(profile.abilityActionVector);Interceptor.flush();
        while(avoidDirection.data.add(36).readS32()!==0)await new Promise(done=>setTimeout(done,10));}
    if(inputPriority){for(const name of inputPriority.installed)Interceptor.revert(profile[name]);Interceptor.flush();
        while(inputPriority.data.add(44).readS32()!==0)await new Promise(done=>setTimeout(done,10));}
    // Take trainer modifiers back off (on the game thread, via the tick hook) before unhooking.
    if(mods.available&&mods.owned.size){
        mods.wanted=new Map();
        const until=Date.now()+1500;
        while(mods.wanted!==null&&Date.now()<until)await new Promise(done=>setTimeout(done,20));
    }
    {const until=Date.now()+500;while(hack.deflectPending&&Date.now()<until)await new Promise(done=>setTimeout(done,10));}
    for(const l of listeners)l.detach();listeners=[];Interceptor.flush();
    if(hack.deflectPending){try{deflectRestore(hack.deflectPending);}catch(_){}hack.deflectPending=null;}
    restoreReplayLimit();restoreLoginPopup();restoreBodies();
    binding=null;
    throwAnimationCache.clear();throwPreparationReceipts.clear();
    event('restored',{combat_fields_written:0});return {ok:true,restored:true,active};
}
rpc.exports={
    initialize(options){
        if(profile)return snapshot();profile=configure(options);predictionScratch=Memory.alloc(16);const opt={scheduling:'exclusive'};
        spatialScratch={};for(const [name,size]of Object.entries({request:0x450,query:112,from:48,to:48,hits:16,stat:8}))spatialScratch[name]=Memory.alloc(size);
        projectileScratch={};for(const [name,size]of Object.entries({request:0x450,query:112,current:48,offset:48,from:48,to:48,delta:16,hits:16,ignored:1}))projectileScratch[name]=Memory.alloc(size);
        throwPreparationScratch={};for(const [name,size]of Object.entries({orders:16,view:16,predicate:16,box:664,emptyBox:664}))throwPreparationScratch[name]=Memory.alloc(size);
        queryScratch={};for(const [name,size]of Object.entries({request:0x450,ignored:1,influence:48,delay:4,end:4,avoid:16,vector:8}))queryScratch[name]=Memory.alloc(size);
        const fn=(name,result,args)=>new NativeFunction(profile[name],result,args,opt);
        native={getRow:fn('getRow','pointer',['pointer','uint8']),fromBack:fn('fromBack','uint8',['pointer','uint8','pointer','uint8','pointer']),
            deflectImpact:fn('deflectImpact','pointer',['pointer']),guardWillBreak:fn('guardWillBreak','uint8',['pointer','float']),
            ignoredInput:fn('ignoredInput','uint8',['pointer','uint8']),available:fn('available','uint8',['pointer','uint8','uint8','uint8','uint8','pointer']),
            maxStructure:fn('maxStructure','float',['pointer']),
            guardDB:fn('guardDB','pointer',['pointer']),
            tryMoveInterrupt:fn('tryMoveInterrupt','uint8',['pointer','pointer']),getASM:fn('getASM','pointer',['pointer']),
            rushProcess:fn('rushProcess','uint8',['pointer','float','pointer','uint32']),
            actionVector:fn('actionVector','pointer',['pointer','pointer','uint8','uint8']),
            abilityActionVector:fn('abilityActionVector','pointer',['pointer','pointer','pointer']),
            avoidAnimations:fn('avoidAnimations','void',['pointer','pointer','pointer','pointer','pointer','pointer','pointer']),
            mirrorAvoidType:fn('mirrorAvoidType','uint8',['uint8','uint8']),
            directionFunction:fn('directionFunction','pointer',[]),cameraInputVector:fn('cameraInputVector','pointer',['pointer','pointer','uint64']),
            movementCardinal:fn('movementCardinal','uint8',['pointer','pointer','float','float']),
            avoidDBDismiss:fn('avoidDBDismiss','uint8',['pointer','uint8','uint8','pointer','uint8']),
            stateInStack:fn('stateInStack','uint8',['pointer','int']),
            runningActionOrders:fn('runningActionOrders','void',['pointer','pointer','uint8']),
            releaseOrderRef:fn('releaseOrderRef','void',['pointer']),throwNotifyClass:fn('throwNotifyClass','pointer',[]),
            findThrowNotify:fn('findThrowNotify','pointer',['pointer','pointer']),throwHitbox:fn('throwHitbox','void',['pointer','pointer','pointer']),
            usedMovable:fn('usedMovable','pointer',['pointer','uint8']),useMovableOrder:fn('useMovableOrder','pointer',['pointer']),hitboxDataDtor:fn('hitboxDataDtor','void',['pointer']),
            notifyTriggerTime:fn('notifyTriggerTime','float',['pointer']),
            canActivate:fn('canActivate','uint8',['pointer','uint32','pointer','pointer','pointer','pointer']),
            findAvoid:fn('findAvoid','uint8',['pointer','pointer','pointer','uint8','pointer']),
            activeAvoid:fn('activeAvoid','uint8',['pointer','pointer','pointer','uint8','pointer','pointer','pointer']),
            avoidDismisses:fn('avoidDismisses','uint8',['pointer','uint8','pointer','pointer','uint8','uint8']),
            avoidTypeMatches:fn('avoidTypeMatches','uint8',['pointer','pointer','pointer','uint8','pointer','uint8']),
            targetables:fn('targetables','pointer',['pointer']),incoming:fn('incoming','uint8',['pointer','pointer','uint8','float']),
            nextHitbox:fn('nextHitbox','pointer',['pointer','uint8','pointer','pointer','pointer']),
            attackInterface:fn('attackInterface','pointer',['pointer','uint8','uint8']),orderTarget:fn('orderTarget','pointer',['pointer']),
            attackRange:fn('attackRange','uint8',['pointer','pointer']),
            orderTimeScale:fn('orderTimeScale','float',['pointer']),throwableTime:fn('throwableTime','float',['pointer']),
            strikeWindow:fn('strikeWindow','uint8',['pointer','pointer','pointer']),
            compatible:fn('compatible','uint8',['pointer','pointer','pointer','pointer']),
            requestCtor:fn('requestCtor','pointer',['pointer','pointer','pointer','pointer']),requestDtor:fn('requestDtor','void',['pointer']),
            assignWeak:fn('assignWeak','void',['pointer','pointer']),
            getTarget:fn('getTarget','pointer',['pointer']),getPad:fn('getPad','pointer',['pointer']),bestAction:fn('bestAction','uint8',['pointer','uint8','pointer']),
            notifyStacked:fn('notifyStacked','void',['pointer','uint8']),
            getInputCondition:fn('getInputCondition','pointer',['pointer','uint8']),
            actorAlreadyHit:fn('actorAlreadyHit','uint8',['pointer','pointer','uint8']),
            orderRunning:fn('orderRunning','uint8',['pointer','uint8','uint8']),
            orderPendingCancel:fn('orderPendingCancel','uint8',['pointer','uint8','float']),
            rangeContains:fn('rangeContains','uint8',['pointer','float']),
            hitTransform:fn('hitTransform','void',['pointer','pointer','pointer','float','uint8']),
            ratioFromFrame:fn('ratioFromFrame','float',['pointer','float']),
            collisionQueryCtor:fn('collisionQueryCtor','pointer',['pointer','uint64','pointer','uint8','pointer']),
            projectileDelta:fn('projectileDelta','pointer',['pointer','pointer','pointer','float']),
            hitboxTransform:fn('hitboxTransform','pointer',['pointer','pointer']),
            collisionQueryCopy:fn('collisionQueryCopy','pointer',['pointer','pointer']),
            rotatorQuat:fn('rotatorQuat','pointer',['pointer','pointer']),
            multiplyTransform:fn('multiplyTransform','pointer',['pointer','pointer','pointer']),
            handleAction:fn('handleAction','void',['pointer','float','pointer','uint8','uint8','pointer','pointer']),
            consume:fn('consume','void',['pointer','uint8','uint8']),consumeMany:fn('consumeMany','void',['pointer','pointer','uint8']),
            guardProcess:fn('guardProcess','uint8',['pointer','float','pointer','uint32']),abilityProcess:fn('abilityProcess','uint8',['pointer','float','pointer','uint32']),
            free:fn('free','void',['pointer'])};
        try{
            resolve();setupHacks(profile);setupExtras();setupReplayLimit();setupLoginPopup();setupBodies();setupModifiers();listeners.push(Interceptor.attach(profile.tick,{onEnter(){if(!gameThread())return;
                try{maintainPendingDodge();}catch(e){lastError=String(e);stats.errors++;}
                if(stopping){if(mods.wanted)try{maintainModifiers();}catch(e){mods.error=String(e);mods.wanted=null;}return;}
                try{maintainHacks();}catch(e){hack.error=String(e);}
                try{maintainExtras();}catch(e){extras.error=String(e);}
                try{maintainReplayLimit();}catch(e){replay.error=String(e);}
                try{maintainLoginPopup();}catch(e){loginPopup.error=String(e);}
                try{maintainBodies();}catch(e){corpse.error=String(e);}
                try{maintainModifiers();}catch(e){mods.error=String(e);}
                gameFrame++;defenseTickets.clear();
                const scanStarted=Date.now();
                try{scanSources();}catch(e){lastError=String(e);stats.errors++;}
                finally{stats.source_scan_max_ms=Math.max(stats.source_scan_max_ms,Date.now()-scanStarted);}
                const now=Date.now();if(now-lastResolve>200){lastResolve=now;resolve();if(valid(binding))updateStructure(binding);}
                if(pendingAudit){const task=pendingAudit;pendingAudit=null;clearTimeout(task.timer);
                    try{task.resolve(auditNativeQueries());}catch(e){task.reject(e);}}
            }}));
            listeners.push(Interceptor.attach(profile.throwableTick,{onEnter(args){
                if(!stopping&&gameThread())try{trackSource(args[0],'throwable');}catch(e){lastError=String(e);stats.errors++;}
            }}));
            listeners.push(Interceptor.attach(profile.throwAtTarget,{onEnter(args){this.p=args[0];},onLeave(){
                if(stopping||!gameThread())return;
                try{markNativeFlight(this.p);observeThrowable(this.p,'released');
                    // Native velocity/target are now established. A close throw
                    // can reach contact before the next normal input-component tick.
                    runPrediction(false);
                }catch(e){lastError=String(e);stats.errors++;event('prediction_error',{source:'throw_release',error:lastError});}
            }}));
            listeners.push(Interceptor.attach(profile.setupThrow,{onEnter(args){this.p=args[0];},onLeave(){
                if(stopping||!gameThread())return;
                try{trackSource(this.p,'throwable');}catch(e){event('throwable_observation_error',{error:String(e)});}
            }}));
            listeners.push(Interceptor.attach(profile.throwFreely,{onEnter(args){this.p=args[0];},onLeave(){
                if(stopping||!gameThread())return;
                try{markNativeFlight(this.p);observeThrowable(this.p,'released_freely');runPrediction(false);}
                catch(e){lastError=String(e);stats.errors++;event('prediction_error',{source:'free_throw_release',error:lastError});}
            }}));
            listeners.push(Interceptor.attach(profile.throwState,{onEnter(args){
                this.p=args[0];this.previous=this.p.add(0x778).readU8();this.requested=args[1].toInt32()&255;
            },onLeave(){
                if(stopping||!gameThread())return;
                try{trackSource(this.p,'throwable');observeThrowable(this.p,'state_changed',{previous:this.previous,requested:this.requested});}
                catch(e){event('throwable_observation_error',{error:String(e)});}
            }}));
            listeners.push(Interceptor.attach(profile.detectionTick,{onEnter(args){
                this.local=binding&&eq(args[0],binding.controller.add(0x1318).readPointer());
                if(this.local){maintainPendingDodge();inputFrame={prepared:false,priority:null};publishInputPriority(lastPriorityReceipt);}
            },onLeave(){if(this.local){
                try{finishInputPriority();}catch(e){lastError=String(e);stats.errors++;if(inputPriority)inputPriority.data.add(40).writeU32(0);}
                try{finishPreparedGuard();}catch(e){lastError=String(e);stats.errors++;event('input_release_error',{error:lastError});}
                const prepared=inputFrame?.prepared;inputFrame=null;
                if(!prepared)runPrediction(false);else publishInputPriority(lastPriorityReceipt);
            }}}));
            listeners.push(Interceptor.attach(profile.playerActionChanged,{onEnter(args){
                if(stopping||!gameThread()||!binding||!eq(args[0],binding.pawn.add(0x1378).readPointer()))return;
                try{const receipt={time_ms:Date.now(),...playerActionState(binding),
                    automatic_request:active>0,input_priority:inputPriority?.data.add(40).readU32()!==0,
                    threat:inputPriority?.reservation??null,recent_game_inputs:recentGameInputs.filter(x=>Date.now()-x.time_ms<1200)};
                    recentPlayerActions.push(receipt);if(recentPlayerActions.length>32)recentPlayerActions.shift();
                    observe('native_player_action',receipt);
                    try{modPlayerAction(receipt.current&&receipt.current.name);}catch(_){}
                }catch(e){lastError=String(e);stats.errors++;event('action_observation_error',{error:lastError});}
            }}));
            listeners.push(Interceptor.attach(profile.abilityProcess,{onEnter(args){
                // Avoid is the first player ability in the validated native list.
                // The detector has reset its interruption state at this point.
                // Guard input is left for its original, later ProcessForPlayer;
                // a successful native Avoid also retains normal input priority.
                if(stopping||active||!inputFrame||inputFrame.prepared||!binding||!eq(args[0],binding.avoid))return;
                inputFrame.prepared=true;stats.pre_ability_ticks++;runPrediction(true);
            }}));
            listeners.push(Interceptor.attach(profile.guardProcess,{onEnter(args){
                this.prepared=null;
                if(!preparedGuard||!inputFrame||!eq(args[0],preparedGuard.b.guard)||!preparedGuard.request.queued)return;
                this.prepared=preparedGuard;
                try{this.prepared.request.native_input_before=guardInputState(this.prepared.b);}catch(_){}
            },onLeave(result){
                const s=this.prepared;if(!s)return;
                s.request.native_processed=true;s.request.activated=(result.toInt32()&255)!==0;
                try{s.request.guard_after=s.b.defense.add(0x2a3).readU8();
                    s.request.native_input_after=guardInputState(s.b);s.request.guard_ability_active=s.b.guard.add(0x390).readU8()!==0;
                    adoptNativeDefense(s);
                    if(s.request.guard_after!==2){stats.guard_window_rejected++;
                        s.request.window_rejection='native_processing_did_not_open_deflect';tryPostGuardAvoid(s);}
                    publishInputPriority(priorityScan?.priority??lastPriorityReceipt);
                }catch(e){s.request.diagnostic_error=String(e);lastError=String(e);stats.errors++;
                    event('guard_post_process_error',{error:lastError});}
            }}));
            listeners.push(Interceptor.attach(profile.dodgeProcess,{onEnter(args){
                this.pending=null;this.directionSaved=null;
                if(stopping||!gameThread()||!pendingDodge||!eq(args[0],pendingDodge.ability))return;
                this.pending=pendingDodge;this.calls=activationTrace.data.add(40).readU32();
                this.pending.native_seen=true;
                // Native direction gathering can span frames. Recheck its
                // cached direction and deliver a fresh ordinary input event if
                // an older manual command or changed target no longer fits.
                try{
                    const next=lastPriorityReceipt?.pending_dodge_direction;
                    if(next){
                        this.pending.directionContext={attacker:ptr(next.attacker),attackerId:next.attacker_id,native_allowed_directions:next.native_allowed_directions};
                        this.pending.request.native_direction_target={attacker:next.attacker,row:next.row};
                    }
                    const context=this.pending.directionContext;
                    if(identity(context.attacker)!==context.attackerId)throw Error('Dodge attacker expired');
                    const direction=selectNativeDodgeInput(this.pending.b,context);
                    if(!direction){finishPendingDodge('native_direction_no_longer_qualified');return;}
                    this.pending.direction=direction;this.pending.request.native_direction_input=direction;
                    if(direction.native_parameter_allowed===false&&actionAvailable(this.pending.b,7)&&
                        native.canActivate(this.pending.ability,this.pending.ability.add(0x338).readU32(),this.pending.b.actorInfo,NIL,NIL,NIL)){
                        active++;let queued;
                        try{queued=deliverNativeDodgeInput(this.pending);}finally{active--;}
                        if(!queued){finishPendingDodge('native_input_refresh_rejected');return;}
                    }
                }catch(e){this.pending.request.direction_error=String(e);finishPendingDodge('native_direction_query_unavailable');return;}
                this.directionReads=inputPriority.direction.add(24).readU32();
                this.directionSaved=beginNativeDodgeInput(this.pending);
                active++;
            },onLeave(){
                endNativeDodgeInput(this.directionSaved);
                if(this.directionSaved)active--;
                const s=this.pending;if(!s||pendingDodge!==s)return;
                try{
                    s.request.native_direction_reads=(s.request.native_direction_reads??0)+inputPriority.direction.add(24).readU32()-this.directionReads;
                    if(activationTrace.data.add(40).readU32()!==this.calls){
                        s.request.native_direction_submitted=[0,4,8].map(offset=>activationTrace.data.add(48+offset).readFloat());
                        const accepted=activationTrace.data.add(44).readU32()!==0&&s.ability.add(0x390).readU8()!==0&&nativeAvoidOrderRunning(s.b,s.ability);
                        finishPendingDodge(accepted?'native_dodge_order_started':'native_dodge_activation_rejected',accepted);
                    }else maintainPendingDodge();
                }catch(e){lastError=String(e);stats.errors++;event('dodge_process_observation_error',{error:lastError});}
            }}));
            listeners.push(Interceptor.attach(profile.handleAction,{onEnter(args){
                // Read-only ring of the game's own logical inputs, not OS keys.
                if(stopping||active||!gameThread()||!binding||!eq(args[2],binding.controller))return;
                const action=args[3].toInt32()&255,now=Date.now(),previous=recentGameInputs[recentGameInputs.length-1];
                if(action===7&&pendingDodge){pendingDodge.owned=false;pendingDodge.request.manual_refresh_preserved=true;}
                if(previous?.action===action){previous.time_ms=now;previous.repeats++;return;}
                recentGameInputs.push({action,time_ms:now,repeats:1,caller:this.returnAddress.sub(main.base).toString()});
                if(recentGameInputs.length>16)recentGameInputs.shift();
            }}));
            listeners.push(Interceptor.attach(profile.avoidDismisses,{onEnter(args){
                this.receipt=null;
                if(stopping||!gameThread()||!binding||!eq(args[0],binding.defense))return;
                this.receipt={type:args[1].toInt32()&255,attacker:args[2].toString(),box:args[3].toString(),
                    mirror:args[4].toInt32()&255,movement_direction:args[5].toInt32()&255};
            },onLeave(result){
                if(!this.receipt)return;
                const allowed=(result.toInt32()&255)!==0;stats.native_avoid_predicate_checks++;
                if(!allowed)stats.native_avoid_predicate_rejections++;
                lastNativeAvoidCheck={...this.receipt,serial:++nativeAvoidCheckSerial,time_ms:Date.now(),dismissal_allowed:allowed};
            }}));
            listeners.push(Interceptor.attach(profile.filter,{onEnter(args){enterHit(this,args,'filter');},onLeave(){leaveHit(this);}}));
            listeners.push(Interceptor.attach(profile.generate,{onEnter(args){enterHit(this,args,'generate');},onLeave(){leaveHit(this);}}));
            setupDeflectWhenHit(profile);  // hit-time deflect; after enterHit so the assist sees the real result
            // Read-only decision receipt, including Parry branches that skip ApplyImpact.
            filterImpactExtras.length=0;  // refilled below by setupDeflectFollowThrough / setupPraise
            listeners.push(Interceptor.attach(profile.filterImpact,{onEnter(args){
                // Read-only receipt first (it records the guard state as the game had it), then the extras.
                this.extras=null;
                try{receiptEnter.call(this,args);}finally{
                    if(filterImpactExtras.length)this.extras=filterImpactExtras.map(h=>{const st={};
                        try{h.onEnter.call(st,args);}catch(e){hack.error=String(e);}return st;});}
            },onLeave(){
                // The extras leave first (the deflect follow-through may change the dismiss reason), then the receipt.
                if(this.extras)filterImpactExtras.forEach((h,i)=>{try{h.onLeave.call(this.extras[i]);}catch(e){hack.error=String(e);}});
                receiptLeave.call(this);
            }}));
            function receiptEnter(args){
                this.observation=null;
                try{const b=binding;if(stopping||!gameThread()||!valid(b)||!eq(args[0],b.defense))return;
                    this.observation={b,hit:describeHit(args[2]),impact:args[4],reason:args[5],
                        before:b.defense.add(0x160).readFloat(),guard_before:b.defense.add(0x2a3).readU8()};
                }catch(e){lastError=String(e);stats.errors++;}
            }
            function receiptLeave(){
                const s=this.observation;if(!s)return;
                try{const reason=s.reason.readU8(),impact=readImpact(s.impact);
                    if(impact.guard===2)stats.native_deflect_decisions++;
                    if([7,8,10].includes(reason))stats.parry_interrupts++;
                    lastDefense={hit:s.hit,...impact,dismiss_reason:reason,dismiss_name:dismissNames[reason]??'Unknown',
                        proceeds_to_impact:reason===0,guard_before:s.guard_before,
                        structure_before:s.before,structure_after_callback:valid(s.b)?s.b.defense.add(0x160).readFloat():null};
                    observe('native_defense',lastDefense);
                }catch(e){lastError=String(e);stats.errors++;}
            }
            setupDeflectFollowThrough(profile);  // after the read-only FilterImpact receipt
            setupPraise(profile);  // after the deflect follow-through, so it sees the final result
            listeners.push(Interceptor.attach(profile.guardDefense,{onEnter(args){
                this.handoff=null;
                if(!stopping&&binding&&eq(args[0],binding.guard)){
                    stats.guard_callbacks++;
                    try{this.handoff=captureNativeDeflectHandoff(args[2],args[3]);}catch(e){lastError=String(e);stats.errors++;event('handoff_error',{error:lastError});}
                }
            },onLeave(){
                const s=this.handoff;this.handoff=null;
                try{finishNativeDeflectHandoff(s);}catch(e){lastError=String(e);stats.errors++;event('handoff_error',{error:lastError});}
            }}));
            listeners.push(Interceptor.attach(profile.avoidActivate,{onEnter(args){
                this.b=!stopping&&binding&&eq(args[0],binding.avoid)?binding:null;
                if(this.b){stats.avoid_activations++;this.before=avoidState(this.b);}
            },onLeave(){if(this.b)observe('native_manual_avoid',{before:this.before,after:avoidState(this.b)});}}));
            listeners.push(Interceptor.attach(profile.pushAvoidWindow,{onEnter(args){
                this.b=!stopping&&binding&&eq(args[0],binding.defense)?binding:null;
                this.pending=(args[2].toInt32()&255)!==0;
                if(this.b)try{this.window=avoidWindowInfo(args[1]);}catch(e){this.window={error:String(e)};}
            },onLeave(){if(this.b)try{observe('native_avoid_window',{pending:this.pending,window:this.window,
                caller:this.returnAddress.sub(main.base).toString(),state:avoidState(this.b),
                recent_game_inputs:recentGameInputs.filter(x=>Date.now()-x.time_ms<1500)});}catch(e){lastError=String(e);stats.errors++;}}}));
            installActivationReceipt();
            installInputPriority();
            installAvoidDirectionInput();
            // Separate health receipt catches damage that bypasses the hit pipeline,
            // including animation-driven damage. This observer never cancels a hit.
            listeners.push(Interceptor.attach(profile.characterDamage,{onEnter(args){
                this.observation=null;
                try{const b=binding;if(stopping||!valid(b)||!eq(args[0],b.pawn.add(0x1350).readPointer()))return;
                    const damage=args[1].readFloat();if(damage<=0)return;
                    // Full synchronous stack unwinding can stall the game on damage.
                    // Preserve the immediate native caller; full stacks were captured
                    // in the diagnostic baseline and are not needed on every hit.
                    const p=this.returnAddress,callers=[p.compare(main.base)>=0&&p.compare(main.base.add(main.size))<0?p.sub(main.base).toString():p.toString()];
                    this.observation={b,requested_damage:damage,instigator:weak(args[1].add(8)).toString(),
                        taken_down:args[1].add(0x13).readU8()!==0,before:health(b),callers};
                    try{this.observation.contacts=recentContacts.filter(c=>Date.now()-c.time_ms<500).map(({key,...receipt})=>receipt);
                        this.observation.avoid_windows=currentAvoidWindows(b);
                        this.observation.recent_game_inputs=recentGameInputs.filter(x=>Date.now()-x.time_ms<1500);
                        this.observation.input_priority=inputPrioritySnapshot();
                        this.observation.priority_transitions=recentPriorityTransitions.filter(x=>Date.now()-x.time_ms<1500);
                        this.observation.player_action=playerActionState(b);
                        this.observation.recent_player_actions=recentPlayerActions.filter(x=>Date.now()-x.time_ms<5000);
                    }catch(e){this.observation.diagnostic_error=String(e);}
                }catch(e){lastError=String(e);stats.errors++;}
            },onLeave(){
                const s=this.observation;if(!s)return;
                try{const {b,...data}=s;lastDamage={...data,after:valid(b)?health(b):null};
                    if(lastDamage.before&&lastDamage.after&&lastDamage.after.current<lastDamage.before.current)stats.health_damage_events++;
                    observe('native_health_damage',lastDamage);
                }catch(e){lastError=String(e);stats.errors++;}
            }}));
            listeners.push(Interceptor.attach(profile.applyImpact,{onEnter(args){
                this.observation=null;
                try{const b=binding;if(stopping||!valid(b)||!eq(args[0].add(0xb0).readPointer(),b.pawn))return;
                    const impact=args[1].add(0x4e0),guard=impact.add(0x1e).readU8();
                    if(guard===2)stats.deflect_results++;else if(guard===1)stats.ordinary_guard_results++;
                    this.observation={b,hit:describeHit(args[1]),...readImpact(impact),structure_before:b.defense.add(0x160).readFloat()};
                }catch(e){lastError=String(e);stats.errors++;}
            },onLeave(){
                const s=this.observation;if(!s)return;
                try{const {b,...data}=s;lastImpact={...data,structure_after:valid(b)?b.defense.add(0x160).readFloat():null};
                    observe('native_settlement',lastImpact);
                }catch(e){lastError=String(e);stats.errors++;}
            }}));
            Interceptor.flush();event('initialized',{build:profile.build,mode:'native-input-request'});return snapshot();
        }catch(e){if(inputPriority){inputPriority.data.add(40).writeU32(0);for(const name of inputPriority.installed)Interceptor.revert(profile[name]);Interceptor.flush();}
            if(avoidDirection){avoidDirection.data.add(20).writeU32(0);Interceptor.revert(profile.abilityActionVector);Interceptor.flush();}
            if(activationTrace){Interceptor.revert(profile.tryActivate);Interceptor.flush();}
            for(const l of listeners)l.detach();listeners=[];throw e;}
    },
    setfeatures(deflect,avoid){if(stopping)throw Error('Agent stopping');userWanted={deflect:!!deflect,avoid:!!avoid};
        if(inputPriority)inputPriority.data.add(40).writeU32(0);lastPriorityReceipt=null;threats.clear();event('features',{...userWanted});return snapshot();},
    audit(){
        if(stopping||pendingAudit)throw Error('Audit unavailable');
        return new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>{pendingAudit=null;reject(Error('Native game-thread audit timed out'));},10000);
            pendingAudit={resolve,reject,timer};
        });
    },
    configure(options){
        const threshold=options?.structure_threshold;
        const enabled=options?.structure_threshold_enabled;
        const gpOn=options?.guard_pause_enabled,gpKey=options?.guard_key,gpPad=options?.guard_pad;
        const dpOn=options?.dodge_pause_enabled,dpKey=options?.dodge_key,dpPad=options?.dodge_pad;
        const speed=options?.attack_speed,noWhiff=options?.no_whiff_slowdown;
        if(speed!==undefined&&!(typeof speed==='number'&&Number.isFinite(speed)&&speed>=0.5&&speed<=3))throw Error('Attack speed must be 0.5-3');
        if(noWhiff!==undefined&&typeof noWhiff!=='boolean')throw Error('No whiff slowdown must be boolean');
        if(speed!==undefined)hack.attack_speed=Math.round(speed*100)/100;
        if(noWhiff!==undefined)hack.no_whiff_slowdown=noWhiff;
        const deflectOn=options?.deflect_when_hit,deflectAll=options?.deflect_all;
        if(deflectOn!==undefined&&typeof deflectOn!=='boolean')throw Error('Deflect when hit must be boolean');
        if(deflectAll!==undefined&&typeof deflectAll!=='boolean')throw Error('Deflect all must be boolean');
        if(deflectAll!==undefined)hack.deflect_all=deflectAll;
        if(deflectOn!==undefined)hack.deflect_when_hit=deflectOn;
        const praiseOn=options?.enemy_praise;
        if(praiseOn!==undefined&&typeof praiseOn!=='boolean')throw Error('Enemy praise must be boolean');
        if(praiseOn!==undefined){hack.enemy_praise=praiseOn;hack.praiseQueue=null;}
        const noReplay=options?.no_replay_limit;
        if(noReplay!==undefined&&typeof noReplay!=='boolean')throw Error('No replay limit must be boolean');
        if(noReplay!==undefined){replay.no_limit=noReplay;replay.checkedAt=0;}
        const blockLogin=options?.block_login_popup;
        if(blockLogin!==undefined&&typeof blockLogin!=='boolean')throw Error('Block sign-in popup must be boolean');
        if(blockLogin!==undefined){loginPopup.block=blockLogin;loginPopup.checkedAt=0;}
        const keepBodies=options?.keep_dead_bodies;
        if(keepBodies!==undefined&&typeof keepBodies!=='boolean')throw Error('Keep dead bodies must be boolean');
        if(keepBodies!==undefined){corpse.keep=keepBodies;corpse.checkedAt=0;}
        const pushBodies=options?.push_dead_bodies;
        if(pushBodies!==undefined&&typeof pushBodies!=='boolean')throw Error('Push dead bodies must be boolean');
        if(pushBodies!==undefined){corpse.push=pushBodies;corpse.checkedAt=0;corpse.nextProbe=0;}
        const grabOn=options?.grab_dodge_enabled;
        if(grabOn!==undefined&&typeof grabOn!=='boolean')throw Error('Grab dodge enabled must be boolean');
        if(grabOn!==undefined)grabDodge.enabled=grabOn;
        const manual=[gpOn,gpKey,gpPad,dpOn,dpKey,dpPad,grabOn,speed,noWhiff,deflectOn,deflectAll,praiseOn,noReplay,blockLogin,keepBodies,pushBodies].some(v=>v!==undefined);
        if(threshold===undefined&&enabled===undefined&&!manual)
            throw Error('No defense setting provided');
        if(dpOn!==undefined&&typeof dpOn!=='boolean')throw Error('Dodge pause enabled must be boolean');
        if(dpKey!==undefined&&!(Number.isInteger(dpKey)&&dpKey>=0&&dpKey<=255))throw Error('Dodge key must be a virtual-key code 0-255');
        if(dpPad!==undefined&&!(Number.isInteger(dpPad)&&dpPad>=0&&dpPad<=0x3ffff))throw Error('Dodge pad must be an XInput mask');
        if(gpOn!==undefined&&typeof gpOn!=='boolean')throw Error('Guard pause enabled must be boolean');
        if(gpKey!==undefined&&!(Number.isInteger(gpKey)&&gpKey>=0&&gpKey<=255))throw Error('Guard key must be a virtual-key code 0-255');
        if(gpPad!==undefined&&!(Number.isInteger(gpPad)&&gpPad>=0&&gpPad<=0x3ffff))throw Error('Guard pad must be an XInput mask');
        if(gpOn!==undefined)guardPause.enabled=gpOn;
        if(gpKey!==undefined)guardPause.key=gpKey;
        if(gpPad!==undefined)guardPause.pad=gpPad;
        if(dpOn!==undefined)guardPause.dodgeEnabled=dpOn;
        if(dpKey!==undefined)guardPause.dodgeKey=dpKey;
        if(dpPad!==undefined)guardPause.dodgePad=dpPad;
        guardPause.checkedAt=0;
        if(!guardPause.enabled)guardPause.heldGuard=false;
        if(!guardPause.dodgeEnabled)guardPause.heldDodge=false;
        if(!guardPause.enabled&&!guardPause.dodgeEnabled)guardPause.held=false;
        if(threshold===undefined&&enabled===undefined){event('settings',{...settings,guard_pause:{...guardPause,api:undefined}});return snapshot();}
        if(threshold!==undefined&&(!Number.isFinite(threshold)||threshold<0||threshold>100))throw Error('Threshold must be between 0 and 100');
        if(enabled!==undefined&&typeof enabled!=='boolean')throw Error('Threshold enabled must be boolean');
        settings={structure_threshold:threshold===undefined?settings.structure_threshold:Math.round(threshold),
            structure_threshold_enabled:enabled===undefined?settings.structure_threshold_enabled!==false:enabled};
        event('settings',settings);return snapshot();
    },
    setmodifiers(wanted,force){
        if(stopping)throw Error('Agent stopping');
        if(!mods.available)throw Error(mods.error||'Modifiers are not available');
        if(wanted===null||typeof wanted!=='object'||Array.isArray(wanted))throw Error('Invalid modifier list');
        const entries=Object.entries(wanted);
        if(entries.length>64||!entries.every(([t,a])=>MOD_TAG.test(t)&&typeof a==='string'&&MOD_ARG.test(a)))throw Error('Invalid modifier list');
        if(force!==undefined&&force!==null&&typeof force!=='boolean')throw Error('Force must be boolean');
        if(typeof force==='boolean')mods.wantForce=force;
        mods.wanted=new Map(entries);
        return {owned:entries.length};
    },
    cleargamemodifiers(names){
        if(stopping)throw Error('Agent stopping');
        if(!mods.available)throw Error(mods.error||'Modifiers are not available');
        if(!Array.isArray(names)||names.length>128||!names.every(t=>typeof t==='string'&&MOD_TAG.test(t)))throw Error('Invalid modifier list');
        mods.clear.push(...names);
        return {queued:mods.clear.length};
    },
    status:snapshot,cleanup
};
