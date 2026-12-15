import { CAST_NAMESPACE, CAST_RECEIVER_URL } from "./cast";
import { CAST_RECEIVER_BOOT } from "../cast-receiver-html.mjs";
import { CHROME90_RUNTIME_POLYFILL_BODY } from "./chrome90-polyfills.mjs";

export { CAST_RECEIVER_BOOT };

// Inline /cast boot runs in Chromecast Ultra's CAF browser (Chrome ~90).
// Keep this script ES2015-compatible: no optional chaining, nullish, or modules.
export const CAST_RECEIVER_HEAD = `(function(){
  var path=location.pathname;
  if(path!=="/cast"&&path!=="/cast/")return;
  if(window.__novaCastBoot)return;
  window.__novaCastBoot="${CAST_RECEIVER_BOOT}";
  ${CHROME90_RUNTIME_POLYFILL_BODY}
  if(document.readyState==="loading"){
    document.write('<script src="${CAST_RECEIVER_URL}"><\\/script>');
  }
})();`;

export const CAST_RECEIVER_START = `(function(){
  var path=location.pathname;
  if(path!=="/cast"&&path!=="/cast/")return;
  if(window.__novaCast)return;
  if(!window.cast||!window.cast.framework)return;
  var ns=${JSON.stringify(CAST_NAMESPACE)};
  var c=window.cast.framework.CastReceiverContext.getInstance();
  var jsonType="JSON";
  if(window.cast.framework.system&&window.cast.framework.system.MessageType&&window.cast.framework.system.MessageType.JSON){
    jsonType=window.cast.framework.system.MessageType.JSON;
  }
  var namespaces={};namespaces[ns]=jsonType;
  window.__novaCast={context:c,namespace:ns,queue:[],handler:null,seenSenders:{}};
  function ensureAuthorizeId(){
    if(!window.__novaCast.authorizeRequestID){
      window.__novaCast.authorizeRequestID=crypto.randomUUID();
    }
    return window.__novaCast.authorizeRequestID;
  }
  function sendAuthorize(id){
    var message={type:"authorize",requestID:ensureAuthorizeId()};
    try{
      if(id)c.sendCustomMessage(ns,id,message);
    }catch(e){}
    try{
      c.sendCustomMessage(ns,undefined,message);
    }catch(e){}
  }
  function announceSender(id){
    if(!id)return;
    window.__novaCast.senderId=id;
    var event={senderId:id,data:{type:"hello"}};
    if(window.__novaCast.handler){
      window.__novaCast.handler(event);
      return;
    }
    ensureAuthorizeId();
    sendAuthorize(id);
    var seen=window.__novaCast.seenSenders;
    if(seen[id])return;
    seen[id]=true;
    window.__novaCast.queue.push(event);
  }
  function announceExistingSenders(){
    var senders=c.getSenders?c.getSenders():[];
    var i,sender,id;
    for(i=0;i<senders.length;i++){
      sender=senders[i];
      id=sender&&sender.id?sender.id:sender;
      if(typeof id==="string")announceSender(id);
    }
  }
  c.addCustomMessageListener(ns,function(event){
    var data=event.data;
    if(typeof data==="string"){
      try{data=JSON.parse(data);}catch(err){return;}
    }
    if(data&&data.type==="hello"){
      announceSender(event.senderId);
      return;
    }
    var normalized={senderId:event.senderId,data:data};
    if(window.__novaCast.handler)window.__novaCast.handler(normalized);
    else window.__novaCast.queue.push(normalized);
  });
  try{
    var sys=window.cast.framework.system;
    if(sys&&sys.EventType){
      c.addEventListener(sys.EventType.SENDER_CONNECTED,function(event){
        announceSender(event&&event.senderId);
      });
      c.addEventListener(sys.EventType.READY,function(){
        window.__novaCast.ready=true;
        announceExistingSenders();
      });
    }
  }catch(e){}
  try{
    var started=c.start({disableIdleTimeout:true,customNamespaces:namespaces});
    if(started&&typeof started.then==="function"){
      started.then(function(){
        window.__novaCast.ready=true;
        announceExistingSenders();
      },function(err){
        window.__novaCast.startError=String(err);
      });
    }
  }catch(e){
    window.__novaCast.startError=String(e);
  }
})();`;
