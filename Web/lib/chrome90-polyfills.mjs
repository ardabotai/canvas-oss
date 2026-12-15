// Chromecast Ultra's CAF browser is Chrome ~90. Keep this ES2015-compatible:
// no optional chaining, nullish coalescing, or modules in the emitted script.
export const CHROME90_RUNTIME_POLYFILL_BODY = `if(!crypto.randomUUID){
    crypto.randomUUID=function(){
      var b=new Uint8Array(16),h=[],i;
      crypto.getRandomValues(b);
      b[6]=(b[6]&15)|64;
      b[8]=(b[8]&63)|128;
      for(i=0;i<16;i++)h.push(("0"+b[i].toString(16)).slice(-2));
      h=h.join("");
      return h.slice(0,8)+"-"+h.slice(8,12)+"-"+h.slice(12,16)+"-"+h.slice(16,20)+"-"+h.slice(20);
    };
  }
  if(typeof structuredClone!=="function"){
    var chrome90CloneError=function(){
      try{return new DOMException("The object could not be cloned.","DataCloneError");}
      catch(e){var err=new Error("The object could not be cloned.");err.name="DataCloneError";return err;}
    };
    var chrome90Clone=function(value,seen){
      var type=typeof value,copy,i,keys,key;
      if(value===null||type==="undefined"||type==="boolean"||type==="number"||type==="string"||type==="bigint")return value;
      if(type==="function"||type==="symbol")throw chrome90CloneError();
      if(typeof Node!=="undefined"&&value instanceof Node)throw chrome90CloneError();
      for(i=0;i<seen.length;i+=2){if(seen[i]===value)return seen[i+1];}
      if(value instanceof Date){
        copy=new Date(value.getTime());
        seen.push(value,copy);
        return copy;
      }
      if(typeof RegExp!=="undefined"&&value instanceof RegExp){
        copy=new RegExp(value.source,value.flags);
        seen.push(value,copy);
        return copy;
      }
      if(typeof Map!=="undefined"&&value instanceof Map){
        copy=new Map();
        seen.push(value,copy);
        value.forEach(function(entry,mapKey){copy.set(chrome90Clone(mapKey,seen),chrome90Clone(entry,seen));});
        return copy;
      }
      if(typeof Set!=="undefined"&&value instanceof Set){
        copy=new Set();
        seen.push(value,copy);
        value.forEach(function(entry){copy.add(chrome90Clone(entry,seen));});
        return copy;
      }
      if(typeof ArrayBuffer!=="undefined"&&value instanceof ArrayBuffer){
        copy=value.slice(0);
        seen.push(value,copy);
        return copy;
      }
      if(typeof DataView!=="undefined"&&value instanceof DataView){
        copy=new DataView(chrome90Clone(value.buffer,seen),value.byteOffset,value.byteLength);
        seen.push(value,copy);
        return copy;
      }
      if(typeof ArrayBuffer!=="undefined"&&ArrayBuffer.isView(value)){
        copy=new value.constructor(chrome90Clone(value.buffer,seen),value.byteOffset,value.length);
        seen.push(value,copy);
        return copy;
      }
      if(Array.isArray(value)){
        copy=[];
        seen.push(value,copy);
        for(i=0;i<value.length;i++)copy[i]=chrome90Clone(value[i],seen);
        return copy;
      }
      if(Object.getPrototypeOf(value)!==Object.prototype&&Object.getPrototypeOf(value)!==null)throw chrome90CloneError();
      copy=Object.create(Object.getPrototypeOf(value));
      seen.push(value,copy);
      keys=Object.keys(value);
      for(i=0;i<keys.length;i++){
        key=keys[i];
        copy[key]=chrome90Clone(value[key],seen);
      }
      return copy;
    };
    window.structuredClone=function(value){return chrome90Clone(value,[]);};
  }
  if(!Array.prototype.at){
    Array.prototype.at=function(n){
      n=Math.trunc(n)||0;
      if(n<0)n+=this.length;
      if(n<0||n>=this.length)return undefined;
      return this[n];
    };
  }
  if(!Object.hasOwn){
    Object.hasOwn=function(obj,key){return Object.prototype.hasOwnProperty.call(obj,key);};
  }
  if(typeof AbortSignal!=="undefined"){
    if(typeof AbortController==="function"&&AbortController.prototype&&AbortController.prototype.abort){
      var chrome90ReasonProbe=new AbortController();
      var chrome90AbortKeepsReason=false;
      try{
        chrome90ReasonProbe.abort("nova-chrome90-reason");
        chrome90AbortKeepsReason=chrome90ReasonProbe.signal.reason==="nova-chrome90-reason";
      }catch(e){
        try{chrome90ReasonProbe.abort();}catch(e2){}
      }
      if(!chrome90AbortKeepsReason){
        var chrome90NativeAbort=AbortController.prototype.abort;
        AbortController.prototype.abort=function(reason){
          var signal=this.signal;
          if(signal&&!signal.aborted&&typeof reason!=="undefined"){
            try{
              Object.defineProperty(signal,"reason",{configurable:true,enumerable:true,writable:true,value:reason});
            }catch(e){
              try{signal.reason=reason;}catch(e2){}
            }
          }
          try{return chrome90NativeAbort.call(this,reason);}catch(e){return chrome90NativeAbort.call(this);}
        };
      }
    }
    if(!AbortSignal.prototype.throwIfAborted){
      AbortSignal.prototype.throwIfAborted=function(){
        if(!this.aborted)return;
        var reason=this.reason;
        if(reason===undefined){
          try{reason=new DOMException("signal is aborted without reason","AbortError");}
          catch(e){reason=new Error("signal is aborted without reason");reason.name="AbortError";}
        }
        throw reason;
      };
    }
    if(!AbortSignal.timeout){
      AbortSignal.timeout=function(ms){
        var controller=new AbortController();
        var timer=setTimeout(function(){
          var err;
          try{err=new DOMException("signal timed out","TimeoutError");}
          catch(e){err=new Error("signal timed out");err.name="TimeoutError";}
          try{controller.abort(err);}catch(e){controller.abort();}
        },ms);
        controller.signal.addEventListener("abort",function(){clearTimeout(timer);});
        return controller.signal;
      };
    }
    if(!AbortSignal.any){
      AbortSignal.any=function(signals){
        var controller=new AbortController();
        var i,signal;
        function onAbort(event){
          var source=event.target;
          for(i=0;i<signals.length;i++)signals[i].removeEventListener("abort",onAbort);
          try{controller.abort(source&&source.reason);}catch(e){controller.abort();}
        }
        for(i=0;i<signals.length;i++){
          signal=signals[i];
          if(signal.aborted){
            onAbort({target:signal});
            return controller.signal;
          }
        }
        for(i=0;i<signals.length;i++)signals[i].addEventListener("abort",onAbort);
        return controller.signal;
      };
    }
  }`;

export const CHROME90_RUNTIME_POLYFILLS = `(function(){
  ${CHROME90_RUNTIME_POLYFILL_BODY}
})();`;
