'use strict';
// Local upload hint only. The receipt still travels in the existing dashboard
// snapshot to the same authenticated mailbox; this file is not a transport.
const fs=require('node:fs'),path=require('node:path');
const {directionSnapshot}=require('./grid_direction.cjs');
const {expectedIdentity}=require('./contracts.cjs');
const terminal=new Set(['applied','conflict','expired']);
const fileFor=root=>path.join(root,'state','direction_ack_due.json');

function refreshAckDue(root,accountKey,mailbox) {
  if (!mailbox || typeof mailbox!=='object' || Array.isArray(mailbox) || !Object.hasOwn(mailbox,'pending'))
    return {updated:false,due:false}; // an unavailable read must not clear a retry
  if (mailbox.pending!==null && (!mailbox.pending || typeof mailbox.pending!=='object' || Array.isArray(mailbox.pending) ||
      typeof mailbox.pending.id!=='string' || !mailbox.pending.id)) return {updated:false,due:false};
  const local=directionSnapshot(root,accountKey),ack=local.lastCloudEvent;
  const valid=typeof ack?.id==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(ack.id) && terminal.has(ack.status);
  const pending=valid && mailbox.pending?.id===ack.id;
  const correction=valid && !mailbox.pending && ack.status==='applied' && mailbox.lastAcknowledged?.id===ack.id &&
    mailbox.lastAcknowledged.status==='expired' && mailbox.advice?.snapshot?.id===ack.id;
  const target=fileFor(root);
  if (pending || correction) {
    const value={accountKey,id:ack.id,status:ack.status};
    let current=null;try{current=JSON.parse(fs.readFileSync(target,'utf8'));}catch{}
    if (current?.accountKey!==value.accountKey || current?.id!==value.id || current?.status!==value.status) {
      const temp=target+'.tmp';fs.writeFileSync(temp,JSON.stringify(value));fs.renameSync(temp,target);
    }
    return {updated:true,due:true};
  }
  try{fs.unlinkSync(target);}catch(e){if(e.code!=='ENOENT')throw e;}
  return {updated:true,due:false};
}

function shouldForceAck(root) {
  try {
    const cfg=JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8'));
    const identity=expectedIdentity(root,cfg),hint=JSON.parse(fs.readFileSync(fileFor(root),'utf8'));
    const ack=directionSnapshot(root,identity.accountKey).lastCloudEvent;
    return hint?.accountKey===identity.accountKey && typeof hint.id==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(hint.id) &&
      terminal.has(hint.status) && ack?.id===hint.id && ack.status===hint.status;
  } catch {return false;}
}
module.exports={refreshAckDue,shouldForceAck};
if(require.main===module)process.exitCode=shouldForceAck(process.env.BG_ROOT || path.join(__dirname,'..'))?0:1;
