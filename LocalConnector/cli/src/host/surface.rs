use super::cdp::CdpSession;
use crate::Error;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::{Duration, SystemTime};

const KEYS: &[&str] = &[
    "Space",
    "KeyK",
    "KeyM",
    "ArrowLeft",
    "ArrowRight",
    "ArrowUp",
    "ArrowDown",
];
const EXPECTED_FIELDS: &[&str] = &["canvasID", "revision", "componentID", "componentVersion"];
const OBSERVATION_TTL_MS: u128 = 5000;
const FIXTURE_JPEG: &[u8] = b"\xff\xd8\xff\xd9";

pub struct HostSurface {
    kind: Kind,
}

enum Kind {
    Cdp {
        page: CdpSession,
        presentation: String,
        browser_mode: std::sync::Arc<std::sync::atomic::AtomicBool>,
        target_id: String,
        agent_browser: Option<super::agent_browser::AgentBrowser>,
        observations: HashMap<String, Value>,
        operations: HashMap<String, (String, Value)>,
        active: bool,
    },
    Fixture(Fixture),
}

struct Fixture {
    pairing: Value,
    identity: Value,
    active: bool,
    media: Option<Value>,
    observations: HashMap<String, Value>,
    operations: HashMap<String, (String, Value)>,
}

impl HostSurface {
    pub fn cdp(
        page: CdpSession,
        presentation: String,
        browser_mode: std::sync::Arc<std::sync::atomic::AtomicBool>,
        target_id: String,
    ) -> Self {
        Self {
            kind: Kind::Cdp {
                page,
                presentation,
                browser_mode,
                target_id,
                agent_browser: None,
                observations: HashMap::new(),
                operations: HashMap::new(),
                active: true,
            },
        }
    }

    pub fn fixture(pairing: Value, identity: Value) -> Self {
        Self::fixture_media(pairing, identity, None)
    }

    pub fn fixture_media(pairing: Value, identity: Value, media: Option<Value>) -> Self {
        Self {
            kind: Kind::Fixture(Fixture {
                pairing,
                identity,
                active: true,
                media,
                observations: HashMap::new(),
                operations: HashMap::new(),
            }),
        }
    }

    pub fn browser(&mut self, args: &Value) -> Result<Value, Error> {
        let Kind::Cdp {
            page,
            presentation,
            active,
            browser_mode,
            target_id,
            agent_browser,
            ..
        } = &mut self.kind
        else {
            return Err(Error::message("browser_requires_owned_chrome"));
        };
        if !*active {
            return Err(Error::message("stale_host_generation"));
        }
        if agent_browser.is_none() {
            *agent_browser = Some(super::agent_browser::AgentBrowser::attach(
                page,
                target_id,
                presentation,
            )?);
        }
        if args["action"] == "access"
            || args["argv"].is_array()
            || args["action"] == "navigate"
            || args["action"] == "canvas"
        {
            browser_mode.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        agent_browser.as_mut().unwrap().command(args, presentation)
    }

    pub fn invalidate(&mut self) {
        match &mut self.kind {
            Kind::Cdp {
                active,
                agent_browser,
                ..
            } => {
                *active = false;
                if let Some(mut backend) = agent_browser.take() {
                    backend.close();
                }
            }
            Kind::Fixture(Fixture { active, .. }) => *active = false,
        }
    }

    pub fn pairing(&self) -> Result<Value, Error> {
        match &self.kind {
            Kind::Fixture(fixture) => {
                if !fixture.active {
                    return Err(Error::message("host_surface_lost"));
                }
                Ok(fixture.pairing.clone())
            }
            Kind::Cdp {
                page,
                presentation,
                active,
                ..
            } => {
                if !*active {
                    return Err(Error::message("host_surface_lost"));
                }
                page.wait_function(
                    "() => !!globalThis.__novaStreaming?.pairing()?.link",
                    Duration::from_secs(20),
                )?;
                if page.url()? != *presentation {
                    return Err(Error::message("host_surface_lost"));
                }
                page.evaluate("() => globalThis.__novaStreaming.pairing()")
            }
        }
    }

    /// Read only owned-page health; never return source, component data or console text.
    pub fn health(&self) -> Result<Value, Error> {
        match &self.kind {
            Kind::Cdp {
                page,
                presentation,
                active,
                ..
            } => {
                if !*active || page.url()? != *presentation {
                    return Err(Error::message("host_surface_lost"));
                }
                page.evaluate(r#"() => {
                    const s=globalThis.__novaStreaming?.snapshot();
                    if (!s) return null;
                    return {private:s.private===true,render:s.render ? {status:s.render.status,revision:s.render.revision,sampledAtUnixMs:s.render.sampledAtUnixMs}:null,
                        recovery:s.recovery ? {status:s.recovery.status,savedAt:s.recovery.savedAt,dataFreshness:s.recovery.dataFreshness}:null,
                        viewport:{width:innerWidth,height:innerHeight,devicePixelRatio:devicePixelRatio},
                        visible:document.visibilityState==='visible'};
                }"#)
            }
            Kind::Fixture(_) => Ok(Value::Null),
        }
    }

    pub fn identity(&self) -> Result<Value, Error> {
        match &self.kind {
            Kind::Fixture(fixture) => {
                if !fixture.active {
                    return Err(Error::message("host_surface_lost"));
                }
                Ok(fixture.identity.clone())
            }
            Kind::Cdp {
                page,
                presentation,
                active,
                ..
            } => {
                if !*active || page.url()? != *presentation {
                    return Err(Error::message("host_surface_lost"));
                }
                let value = page.evaluate("() => globalThis.__novaStreaming?.snapshot()")?;
                if value.is_null() {
                    return Err(Error::message("host_bridge_unavailable"));
                }
                Ok(value)
            }
        }
    }

    pub fn observe(&mut self, args: &Value) -> Result<Value, Error> {
        match &mut self.kind {
            Kind::Fixture(fixture) => observe_fixture(fixture, args),
            Kind::Cdp {
                page,
                presentation,
                observations,
                active,
                ..
            } => {
                if !*active || page.url()? != *presentation {
                    return Err(Error::message("host_surface_lost"));
                }
                observe_cdp(page, observations, args)
            }
        }
    }

    pub fn input(&mut self, args: &Value) -> Result<Value, Error> {
        match &mut self.kind {
            Kind::Fixture(fixture) => input_fixture(fixture, args),
            Kind::Cdp {
                page,
                presentation,
                observations,
                operations,
                active,
                ..
            } => {
                if !*active || page.url()? != *presentation {
                    return Err(Error::message("host_surface_lost"));
                }
                input_cdp(page, observations, operations, args)
            }
        }
    }
}

fn observe_fixture(fixture: &mut Fixture, args: &Value) -> Result<Value, Error> {
    if !fixture.active {
        return Err(Error::message("host_surface_lost"));
    }
    let Some(media) = fixture.media.as_ref() else {
        return Err(Error::message("host_media_not_found"));
    };
    if fixture.identity["private"] == true || media["private"] == true {
        return Err(Error::message("host_surface_private"));
    }
    if !fields_match(args, &fixture.identity, &[]) {
        return Err(Error::message("stale_host_surface"));
    }
    if media["authFields"] == true {
        return Err(Error::message("host_surface_private"));
    }
    if media["occluded"] == true {
        return Err(Error::message("host_media_occluded_or_ambiguous"));
    }
    let target = media["target"].clone();
    target_error(&target)?;
    if target["componentID"] != args["componentID"]
        || target["componentVersion"] != args["componentVersion"]
        || target["mediaSlot"] != args["mediaSlot"]
    {
        return Err(Error::message("host_media_not_found"));
    }
    store_observation(
        &mut fixture.observations,
        args,
        &target,
        &media["documents"],
        FIXTURE_JPEG,
    )
}

fn input_fixture(fixture: &mut Fixture, args: &Value) -> Result<Value, Error> {
    if !fixture.active {
        return Err(Error::message("host_surface_lost"));
    }
    let operation_id = validate_operation(args)?;
    if let Some(result) = replay_operation(&fixture.operations, operation_id, args)? {
        return Ok(result);
    }
    if fixture.operations.len() >= 1000 {
        return Err(Error::message("host_operation_capacity"));
    }
    validate_action(args)?;
    let Some(media) = fixture.media.as_ref() else {
        return Err(Error::message("stale_host_observation"));
    };
    if fixture.identity["private"] == true
        || media["private"] == true
        || media["authFields"] == true
    {
        return Err(Error::message("host_surface_private"));
    }
    if media["occluded"] == true {
        return Err(Error::message("host_media_occluded_or_ambiguous"));
    }
    let observation = take_fresh_observation(&mut fixture.observations, args)?;
    let target = media["target"].clone();
    if observation["data"] != target {
        return Err(Error::message("stale_provider_frame"));
    }
    if !same_documents(&observation["documents"], &media["documents"]) {
        return Err(Error::message("stale_provider_document"));
    }
    if args["action"] == "click" {
        let rect = &target["rect"];
        if !click_in_bounds(
            args["x"].as_f64().unwrap_or(f64::NAN),
            args["y"].as_f64().unwrap_or(f64::NAN),
            rect["width"].as_f64().unwrap_or(0.0),
            rect["height"].as_f64().unwrap_or(0.0),
        ) {
            return Err(Error::message("host_input_out_of_bounds"));
        }
    }
    let value = json!({"dispatched":true,"outcome":"input_dispatched","observationRequired":true});
    fixture
        .operations
        .insert(operation_id.to_owned(), (args.to_string(), value.clone()));
    Ok(value)
}

fn observe_cdp(
    page: &CdpSession,
    observations: &mut HashMap<String, Value>,
    args: &Value,
) -> Result<Value, Error> {
    let identity = page.evaluate("() => globalThis.__novaStreaming?.snapshot()")?;
    if identity.is_null() {
        return Err(Error::message("host_bridge_unavailable"));
    }
    if identity["private"] == true {
        return Err(Error::message("host_surface_private"));
    }
    if !fields_match(args, &identity, &[]) {
        return Err(Error::message("stale_host_surface"));
    }
    let target = locate_target(page, args)?;
    let documents = child_frame_state(page, &target)?;
    let image = page.screenshot_jpeg(&target["rect"])?;
    if image.len() > 1_500_000 {
        return Err(Error::message("host_image_too_large"));
    }
    let after = locate_target(page, args)?;
    if after != target {
        return Err(Error::message("stale_provider_frame"));
    }
    let after_documents = child_frame_state(page, &after)?;
    if !same_documents(&documents, &after_documents) {
        return Err(Error::message("stale_provider_document"));
    }
    store_observation(observations, args, &target, &documents, &image)
}

fn input_cdp(
    page: &CdpSession,
    observations: &mut HashMap<String, Value>,
    operations: &mut HashMap<String, (String, Value)>,
    args: &Value,
) -> Result<Value, Error> {
    let operation_id = validate_operation(args)?;
    if let Some(result) = replay_operation(operations, operation_id, args)? {
        return Ok(result);
    }
    if operations.len() >= 1000 {
        return Err(Error::message("host_operation_capacity"));
    }
    validate_action(args)?;
    let identity = page.evaluate("() => globalThis.__novaStreaming?.snapshot()")?;
    if identity["private"] == true {
        return Err(Error::message("host_surface_private"));
    }
    if !fields_match(args, &identity, &[]) {
        return Err(Error::message("stale_host_surface"));
    }
    let observation = take_fresh_observation(observations, args)?;
    let target = locate_target(page, args)?;
    if observation["data"] != target {
        return Err(Error::message("stale_provider_frame"));
    }
    let rect = &target["rect"];
    let action = args["action"].as_str().unwrap_or("");
    let point = if action == "click" {
        let x = args["x"].as_f64().unwrap_or(f64::NAN);
        let y = args["y"].as_f64().unwrap_or(f64::NAN);
        if !click_in_bounds(
            x,
            y,
            rect["width"].as_f64().unwrap_or(0.0),
            rect["height"].as_f64().unwrap_or(0.0),
        ) {
            return Err(Error::message("host_input_out_of_bounds"));
        }
        Some((
            rect["x"].as_f64().unwrap_or(0.0) + x,
            rect["y"].as_f64().unwrap_or(0.0) + y,
        ))
    } else {
        None
    };
    if let Some((x, y)) = point {
        page.hover(x, y)?;
    }
    let mut pointed = args.clone();
    if let Some((x, y)) = point {
        pointed["point"] = json!({"x": x, "y": y});
    } else {
        pointed["focus"] = json!(true);
    }
    let visible = locate_target(page, &pointed)?;
    if visible != target {
        return Err(Error::message("stale_provider_frame"));
    }
    let documents = child_frame_state(page, &target)?;
    if !same_documents(&observation["documents"], &documents) {
        return Err(Error::message("stale_provider_document"));
    }
    let result = if let Some((x, y)) = point {
        page.click(x, y)
    } else {
        page.press(args["key"].as_str().unwrap_or(""))
    };
    let value = match result {
        Ok(()) => {
            json!({"dispatched":true,"outcome":"input_dispatched","observationRequired":true})
        }
        Err(_) => {
            json!({"dispatched":null,"outcome":"unknown_outcome","observationRequired":true})
        }
    };
    operations.insert(operation_id.to_owned(), (args.to_string(), value.clone()));
    Ok(value)
}

fn locate_target(page: &CdpSession, args: &Value) -> Result<Value, Error> {
    let target = page.evaluate_arg(
        &format!("(args) => {{ {TARGET_JS} return target(args); }}"),
        args,
    )?;
    target_error(&target)?;
    Ok(target)
}

fn target_error(target: &Value) -> Result<(), Error> {
    if let Some(error) = target["error"].as_str() {
        return Err(Error::message(error));
    }
    Ok(())
}

fn child_frame_state(page: &CdpSession, target: &Value) -> Result<Value, Error> {
    let src = target["src"].as_str().unwrap_or("");
    let name = target["frameName"].as_str().unwrap_or("");
    if src.is_empty() {
        return Err(Error::message("stale_provider_frame"));
    }
    if name.is_empty() {
        return Err(Error::message("bound_player_not_found"));
    }
    let tree = page.frame_tree()?;
    let Some(frame_id) = super::cdp::find_bound_frame(&tree["frameTree"], src, name) else {
        return Err(Error::message("bound_player_not_found"));
    };
    let mut frames = Vec::new();
    for id in descendant_frame_ids(&tree["frameTree"], &frame_id) {
        let context = page.isolated_world(&id, "nova-host-surface")?;
        let auth = page.evaluate_in_context(AUTH_JS, context)?;
        if auth == true {
            return Err(Error::message("host_surface_private"));
        }
        let document = page.evaluate_in_context(DOCUMENT_JS, context)?;
        target_error(&document)?;
        frames.push(json!({
            "id": id,
            "loaderId": super::cdp::frame_loader_id(&tree["frameTree"], &id),
            "document": document
        }));
    }
    Ok(json!({ "frames": frames }))
}

fn descendant_frame_ids(node: &Value, root_id: &str) -> Vec<String> {
    let mut ids = Vec::new();
    collect_descendant_frame_ids(node, root_id, false, &mut ids);
    if ids.is_empty() && !root_id.is_empty() {
        ids.push(root_id.to_owned());
    }
    ids
}

fn collect_descendant_frame_ids(node: &Value, root_id: &str, inside: bool, ids: &mut Vec<String>) {
    let id = node["frame"]["id"].as_str().unwrap_or("");
    let now_inside = inside || id == root_id;
    if now_inside && !id.is_empty() {
        ids.push(id.to_owned());
    }
    for child in node["childFrames"].as_array().into_iter().flatten() {
        collect_descendant_frame_ids(child, root_id, now_inside, ids);
    }
}

fn store_observation(
    observations: &mut HashMap<String, Value>,
    args: &Value,
    data: &Value,
    documents: &Value,
    image: &[u8],
) -> Result<Value, Error> {
    let observation_id = super::protocol::uuid();
    let expires_at = now_ms().saturating_add(OBSERVATION_TTL_MS);
    observations.clear();
    observations.insert(
        observation_id.clone(),
        json!({
            "args": args,
            "data": data,
            "documents": documents,
            "expiresAtMs": expires_at as u64
        }),
    );
    Ok(json!({
        "observationID": observation_id,
        "canvasID": args["canvasID"],
        "revision": args["revision"],
        "componentID": args["componentID"],
        "componentVersion": args["componentVersion"],
        "mediaSlot": args["mediaSlot"],
        "viewport": data["viewport"],
        "clip": data["rect"],
        "mimeType": "image/jpeg",
        "image": base64::Engine::encode(&base64::engine::general_purpose::STANDARD, image),
        "expiresInMs": OBSERVATION_TTL_MS as u64
    }))
}

fn take_fresh_observation(
    observations: &mut HashMap<String, Value>,
    args: &Value,
) -> Result<Value, Error> {
    let observation = observations
        .get(args["observationID"].as_str().unwrap_or(""))
        .cloned()
        .ok_or_else(|| Error::message("stale_host_observation"))?;
    if observation_expired(
        observation["expiresAtMs"].as_u64().unwrap_or(0) as u128,
        now_ms(),
    ) || !fields_match(&observation["args"], args, &["mediaSlot"])
    {
        observations.clear();
        return Err(Error::message("stale_host_observation"));
    }
    observations.clear();
    Ok(observation)
}

fn validate_operation(args: &Value) -> Result<&str, Error> {
    let operation_id = args["operationID"].as_str().unwrap_or("");
    if operation_id.is_empty() || operation_id.len() > 160 {
        return Err(Error::message("invalid_operation_id"));
    }
    Ok(operation_id)
}

fn replay_operation(
    operations: &HashMap<String, (String, Value)>,
    operation_id: &str,
    args: &Value,
) -> Result<Option<Value>, Error> {
    if let Some((old, result)) = operations.get(operation_id) {
        if old != &args.to_string() {
            return Err(Error::message("operation_conflict"));
        }
        return Ok(Some(result.clone()));
    }
    Ok(None)
}

fn validate_action(args: &Value) -> Result<(), Error> {
    let action = args["action"].as_str().unwrap_or("");
    if action != "click" && action != "key"
        || action == "key" && !KEYS.contains(&args["key"].as_str().unwrap_or(""))
    {
        return Err(Error::message("host_input_not_allowed"));
    }
    Ok(())
}

fn fields_match(left: &Value, right: &Value, extra: &[&str]) -> bool {
    EXPECTED_FIELDS
        .iter()
        .chain(extra)
        .all(|key| left[*key] == right[*key])
}

fn observation_expired(expires_at_ms: u128, now_ms: u128) -> bool {
    now_ms >= expires_at_ms
}

fn click_in_bounds(x: f64, y: f64, width: f64, height: f64) -> bool {
    x.is_finite() && y.is_finite() && x >= 0.0 && y >= 0.0 && x < width && y < height
}

fn same_documents(before: &Value, after: &Value) -> bool {
    before == after
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// Walks this document, open shadow roots, and same-origin nested frames.
/// Cross-origin descendants are covered by evaluating this in each CDP frame.
const AUTH_JS: &str = r#"() => {
  const AUTH = 'input[type=password],input[type=email],input[autocomplete=username],input[autocomplete=current-password]';
  const visitRoot = (root) => {
    if (!root || typeof root.querySelector !== 'function') return false;
    if (root.querySelector(AUTH)) return true;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot && visitRoot(el.shadowRoot)) return true;
    }
    return false;
  };
  const visitDocument = (doc) => {
    if (!doc) return false;
    if (visitRoot(doc)) return true;
    const frames = doc.querySelectorAll('iframe,frame');
    for (const frame of frames) {
      try {
        if (visitDocument(frame.contentDocument)) return true;
      } catch (e) {}
    }
    return false;
  };
  return visitDocument(document);
}"#;

const DOCUMENT_JS: &str = r#"() => {
  if (document.getAnimations({subtree:true}).length) {
    return { error: 'host_media_occluded_or_ambiguous' };
  }
  const fnv = (text) => {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  };
  const boxes = [];
  const shadowParts = [];
  const visit = (root) => {
    for (const el of root.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      boxes.push([Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]);
      if (el.shadowRoot) {
        shadowParts.push(el.shadowRoot.innerHTML || '');
        visit(el.shadowRoot);
      }
    }
  };
  visit(document);
  const html = document.documentElement ? document.documentElement.innerHTML : '';
  const nav = performance.getEntriesByType('navigation')[0];
  return {
    href: location.href,
    title: document.title,
    htmlLength: html.length,
    htmlHash: fnv(html),
    shadowHash: fnv(shadowParts.join('\0')),
    textLength: (document.body && document.body.innerText || '').length,
    childCount: document.body ? document.body.childElementCount : 0,
    readyState: document.readyState,
    navigationEpoch: performance.timeOrigin,
    navigationStart: nav && nav.startTime,
    width: innerWidth,
    height: innerHeight,
    x: scrollX,
    y: scrollY,
    boxes
  };
}"#;

const TARGET_JS: &str = r#"
async function target(args) {
  const AUTH = 'input[type=password],input[type=email],input[autocomplete=username],input[autocomplete=current-password]';
  const handles = [...document.querySelectorAll('div.component-surface[data-candidate="false"] iframe.media-player')];
  for (const el of handles) {
    const parent = el.closest('.component-surface');
    const rect = el.getBoundingClientRect(), clip = el.parentElement.getBoundingClientRect();
    const x = Math.max(0, rect.x, clip.x), y = Math.max(0, rect.y, clip.y);
    const right = Math.min(innerWidth, rect.right, clip.right), bottom = Math.min(innerHeight, rect.bottom, clip.bottom);
    const data = {
      componentID: parent.dataset.componentId,
      componentVersion: Number(parent.dataset.componentVersion),
      mediaSlot: el.dataset.mediaSlot,
      src: el.src,
      rect: { x, y, width: right - x, height: bottom - y },
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      hidden: getComputedStyle(el).visibility !== 'visible' || getComputedStyle(el).display === 'none',
    };
    if (data.componentID !== args.componentID || data.componentVersion !== args.componentVersion || data.mediaSlot !== args.mediaSlot) continue;
    let url;
    try { url = new URL(data.src); } catch { return { error: 'host_media_not_admitted' }; }
    const localFixture = location.hostname === '127.0.0.1' && url.origin === location.origin && url.pathname === '/provider-fixture';
    const admitted = url.protocol === 'https:' && ((['www.youtube.com','www.youtube-nocookie.com'].includes(url.hostname) && /^\/embed\/[A-Za-z0-9_-]+$/.test(url.pathname)) || (url.hostname === 'player.vimeo.com' && /^\/video\/\d+$/.test(url.pathname)));
    if ((!admitted && !localFixture) || data.hidden || data.rect.width < 1 || data.rect.height < 1) return { error: 'host_media_not_admitted' };
    const frameName = `nova-media:${data.componentID}:${data.mediaSlot}`;
    el.setAttribute('name', frameName);
    data.frameName = frameName;
    const style = getComputedStyle(el);
    const opaqueBackdrop = style.backgroundClip === 'border-box' && /^rgb\(\d+, \d+, \d+\)$/.test(style.backgroundColor);
    let opaqueDocument = false;
    try {
      const doc = el.contentDocument;
      if (doc) {
        const visitAuth = (root) => {
          if (!root || typeof root.querySelector !== 'function') return false;
          if (root.querySelector(AUTH)) return true;
          for (const node of root.querySelectorAll('*')) {
            if (node.shadowRoot && visitAuth(node.shadowRoot)) return true;
          }
          return false;
        };
        const visitAuthDoc = (nested) => {
          if (!nested) return false;
          if (visitAuth(nested)) return true;
          for (const frame of nested.querySelectorAll('iframe,frame')) {
            try { if (visitAuthDoc(frame.contentDocument)) return true; } catch (e) {}
          }
          return false;
        };
        if (visitAuthDoc(doc)) return { error: 'host_surface_private' };
        if (doc.getAnimations({subtree:true}).length) return { error: 'host_media_occluded_or_ambiguous' };
        const unambiguous = (node) => {
          const s = getComputedStyle(node);
          return s.opacity === '1' && s.visibility === 'visible' && s.display !== 'none' && s.filter === 'none' && s.backdropFilter === 'none' && s.mixBlendMode === 'normal' && s.transform === 'none' && s.clipPath === 'none' && s.maskImage === 'none' && s.borderRadius === '0px' && s.backgroundClip === 'border-box';
        };
        const opaque = (node) => node && unambiguous(node) && /^rgb\(\d+, \d+, \d+\)$/.test(getComputedStyle(node).backgroundColor);
        const body = doc.body, r = body && body.getBoundingClientRect();
        opaqueDocument = unambiguous(doc.documentElement) && (opaque(doc.documentElement) || (opaque(body) && r.x <= 0 && r.y <= 0 && r.right >= doc.defaultView.innerWidth && r.bottom >= doc.defaultView.innerHeight));
      }
    } catch (e) {}
    if (!opaqueBackdrop && !opaqueDocument) return { error: 'host_media_occluded_or_ambiguous' };
    if (el.getAnimations({subtree:true}).length) return { error: 'host_media_occluded_or_ambiguous' };
    if (args.focus) el.focus();
    const visible = await new Promise((resolve) => {
      if (!('isVisible' in IntersectionObserverEntry.prototype)) return resolve(false);
      const finish = (value) => { clearTimeout(timer); observer.disconnect(); resolve(value); };
      const exclusive = () => {
        const overlaps = (other) => {
          const r = other.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.left < data.rect.x + data.rect.width && r.right > data.rect.x && r.top < data.rect.y + data.rect.height && r.bottom > data.rect.y;
        };
        const visit = (root) => Array.from(root.querySelectorAll('*')).every((other) => (other === el || !other.matches('iframe.media-player') || !overlaps(other)) && (!other.shadowRoot || visit(other.shadowRoot)));
        if (!visit(document)) return false;
        for (let node = el; node; node = node.parentElement) {
          const s = getComputedStyle(node);
          if (s.opacity !== '1' || s.mixBlendMode !== 'normal' || s.filter !== 'none' || s.backdropFilter !== 'none') return false;
        }
        const s = getComputedStyle(el);
        return s.borderRadius === '0px' && s.clipPath === 'none' && s.maskImage === 'none';
      };
      const point = args.point;
      const observer = new IntersectionObserver(([entry]) => {
        const r = entry.intersectionRect;
        finish(el.isConnected && exclusive() && entry.isVisible === true && r.x <= data.rect.x && r.y <= data.rect.y && r.right >= data.rect.x + data.rect.width && r.bottom >= data.rect.y + data.rect.height && (!point || document.elementFromPoint(point.x, point.y) === el));
      }, { trackVisibility: true, delay: 100 });
      const timer = setTimeout(() => finish(false), 1000);
      observer.observe(el);
    });
    if (!visible) return { error: 'host_media_occluded_or_ambiguous' };
    if (args.focus && document.activeElement !== el) return { error: 'host_media_occluded_or_ambiguous' };
    return data;
  }
  return { error: 'host_media_not_found' };
}
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn media_args() -> Value {
        json!({
            "canvasID": "canvas-1",
            "revision": 2,
            "componentID": "comp-1",
            "componentVersion": 3,
            "mediaSlot": "player"
        })
    }

    fn media_target() -> Value {
        json!({
            "componentID": "comp-1",
            "componentVersion": 3,
            "mediaSlot": "player",
            "src": "https://www.youtube.com/embed/abcdefghijk",
            "rect": {"x": 10.0, "y": 20.0, "width": 640.0, "height": 360.0},
            "viewport": {"width": 1920, "height": 1080, "dpr": 1}
        })
    }

    fn media_surface() -> HostSurface {
        HostSurface::fixture_media(
            json!({"link":"https://nova.ardabot.ai/agent#fixture"}),
            json!({
                "canvasID": "canvas-1",
                "revision": 2,
                "componentID": "comp-1",
                "componentVersion": 3,
                "private": false
            }),
            Some(json!({
                "target": media_target(),
                "documents": {"href":"https://www.youtube.com/embed/abcdefghijk","boxes":[[0,0,640,360]]},
                "private": false,
                "authFields": false,
                "occluded": false
            })),
        )
    }

    #[test]
    fn observation_expiry_is_absolute() {
        assert!(observation_expired(100, 100));
        assert!(observation_expired(100, 101));
        assert!(!observation_expired(101, 100));
    }

    #[test]
    fn expected_fields_include_revision_component_and_slot() {
        let args = media_args();
        assert!(fields_match(&args, &args, &["mediaSlot"]));
        let mut stale = args.clone();
        stale["revision"] = json!(99);
        assert!(!fields_match(&stale, &args, &[]));
        let mut slot = args.clone();
        slot["mediaSlot"] = json!("other");
        assert!(!fields_match(&slot, &args, &["mediaSlot"]));
    }

    #[test]
    fn click_geometry_rejects_out_of_bounds_and_non_finite() {
        assert!(click_in_bounds(0.0, 0.0, 10.0, 10.0));
        assert!(!click_in_bounds(10.0, 0.0, 10.0, 10.0));
        assert!(!click_in_bounds(-1.0, 0.0, 10.0, 10.0));
        assert!(!click_in_bounds(f64::NAN, 0.0, 10.0, 10.0));
    }

    #[test]
    fn fixture_observe_and_input_revalidate_identity_privacy_and_geometry() {
        let mut surface = media_surface();
        let shot = surface.observe(&media_args()).unwrap();
        assert_eq!(shot["expiresInMs"], 5000);
        let stored = match &surface.kind {
            Kind::Fixture(fixture) => fixture
                .observations
                .get(shot["observationID"].as_str().unwrap())
                .unwrap()
                .clone(),
            _ => panic!("expected fixture"),
        };
        assert!(stored["expiresAtMs"].as_u64().unwrap() > now_ms() as u64);
        let click = json!({
            "operationID": "op-1",
            "action": "click",
            "x": 8.0,
            "y": 9.0,
            "observationID": shot["observationID"],
            "canvasID": "canvas-1",
            "revision": 2,
            "componentID": "comp-1",
            "componentVersion": 3,
            "mediaSlot": "player"
        });
        assert_eq!(surface.input(&click).unwrap()["dispatched"], true);
        assert_eq!(
            surface.input(&click).unwrap()["outcome"],
            "input_dispatched"
        );

        let mut stale_rev = media_surface();
        let mut bad_rev = media_args();
        bad_rev["revision"] = json!(1);
        assert_eq!(
            stale_rev.observe(&bad_rev).unwrap_err().to_string(),
            "stale_host_surface"
        );

        let mut private = media_surface();
        if let Kind::Fixture(fixture) = &mut private.kind {
            fixture.identity["private"] = json!(true);
        }
        assert_eq!(
            private.observe(&media_args()).unwrap_err().to_string(),
            "host_surface_private"
        );

        let mut auth = media_surface();
        if let Kind::Fixture(fixture) = &mut auth.kind {
            fixture.media.as_mut().unwrap()["authFields"] = json!(true);
        }
        assert_eq!(
            auth.observe(&media_args()).unwrap_err().to_string(),
            "host_surface_private"
        );

        let mut occluded = media_surface();
        if let Kind::Fixture(fixture) = &mut occluded.kind {
            fixture.media.as_mut().unwrap()["occluded"] = json!(true);
        }
        assert_eq!(
            occluded.observe(&media_args()).unwrap_err().to_string(),
            "host_media_occluded_or_ambiguous"
        );

        let mut expired = media_surface();
        let shot = expired.observe(&media_args()).unwrap();
        if let Kind::Fixture(fixture) = &mut expired.kind {
            let id = shot["observationID"].as_str().unwrap().to_owned();
            fixture.observations.get_mut(&id).unwrap()["expiresAtMs"] = json!(1);
        }
        let late = json!({
            "operationID": "op-expired",
            "action": "click",
            "x": 1.0,
            "y": 1.0,
            "observationID": shot["observationID"],
            "canvasID": "canvas-1",
            "revision": 2,
            "componentID": "comp-1",
            "componentVersion": 3,
            "mediaSlot": "player"
        });
        assert_eq!(
            expired.input(&late).unwrap_err().to_string(),
            "stale_host_observation"
        );

        let mut bounds = media_surface();
        let shot = bounds.observe(&media_args()).unwrap();
        let oob = json!({
            "operationID": "op-oob",
            "action": "click",
            "x": 999.0,
            "y": 1.0,
            "observationID": shot["observationID"],
            "canvasID": "canvas-1",
            "revision": 2,
            "componentID": "comp-1",
            "componentVersion": 3,
            "mediaSlot": "player"
        });
        assert_eq!(
            bounds.input(&oob).unwrap_err().to_string(),
            "host_input_out_of_bounds"
        );

        let mut stale_frame = media_surface();
        let shot = stale_frame.observe(&media_args()).unwrap();
        if let Kind::Fixture(fixture) = &mut stale_frame.kind {
            fixture.media.as_mut().unwrap()["target"]["src"] =
                json!("https://player.vimeo.com/video/1");
        }
        let click = json!({
            "operationID": "op-frame",
            "action": "click",
            "x": 1.0,
            "y": 1.0,
            "observationID": shot["observationID"],
            "canvasID": "canvas-1",
            "revision": 2,
            "componentID": "comp-1",
            "componentVersion": 3,
            "mediaSlot": "player"
        });
        assert_eq!(
            stale_frame.input(&click).unwrap_err().to_string(),
            "stale_provider_frame"
        );

        let mut stale_doc = media_surface();
        let shot = stale_doc.observe(&media_args()).unwrap();
        if let Kind::Fixture(fixture) = &mut stale_doc.kind {
            fixture.media.as_mut().unwrap()["documents"]["htmlHash"] = json!(99);
        }
        let click = json!({
            "operationID": "op-doc",
            "action": "click",
            "x": 1.0,
            "y": 1.0,
            "observationID": shot["observationID"],
            "canvasID": "canvas-1",
            "revision": 2,
            "componentID": "comp-1",
            "componentVersion": 3,
            "mediaSlot": "player"
        });
        assert_eq!(
            stale_doc.input(&click).unwrap_err().to_string(),
            "stale_provider_document"
        );
    }

    #[test]
    fn document_fingerprint_is_the_document_not_just_url_and_boxes() {
        let geometry = json!({
            "href": "https://www.youtube.com/embed/abcdefghijk",
            "boxes": [[0, 0, 640, 360]],
            "width": 640,
            "height": 360,
            "x": 0,
            "y": 0
        });
        let mut reload = geometry.clone();
        reload["htmlHash"] = json!(1);
        reload["htmlLength"] = json!(1200);
        reload["title"] = json!("Watch");
        reload["textLength"] = json!(80);
        reload["childCount"] = json!(3);
        reload["readyState"] = json!("complete");
        reload["shadowHash"] = json!(11);
        reload["navigationEpoch"] = json!(1000.0);
        let mut replaced = reload.clone();
        replaced["htmlHash"] = json!(2);
        let mut shadow = reload.clone();
        shadow["shadowHash"] = json!(22);
        let mut navigated = reload.clone();
        navigated["navigationEpoch"] = json!(2000.0);
        assert_eq!(geometry["href"], reload["href"]);
        assert_eq!(geometry["boxes"], replaced["boxes"]);
        assert!(!same_documents(&geometry, &reload));
        assert!(!same_documents(&reload, &replaced));
        assert!(!same_documents(&reload, &shadow));
        assert!(!same_documents(&reload, &navigated));
        assert!(same_documents(&reload, &reload));
        assert!(DOCUMENT_JS.contains("htmlHash"));
        assert!(DOCUMENT_JS.contains("shadowHash"));
        assert!(DOCUMENT_JS.contains("shadowRoot"));
        assert!(DOCUMENT_JS.contains("navigationEpoch"));
        assert!(DOCUMENT_JS.contains("performance.timeOrigin"));
        let observed = json!({
            "frames": [{
                "id": "media",
                "loaderId": "load-1",
                "document": reload
            }, {
                "id": "child",
                "loaderId": "load-child-1",
                "document": {"href":"https://accounts.example/embed","htmlHash":1}
            }]
        });
        let mut nested = observed.clone();
        nested["frames"][1]["document"]["htmlHash"] = json!(9);
        let mut epoch = observed.clone();
        epoch["frames"][0]["loaderId"] = json!("load-2");
        assert!(!same_documents(&observed, &nested));
        assert!(!same_documents(&observed, &epoch));
        assert!(same_documents(&observed, &observed));
        assert!(TARGET_JS.contains("frameName"));
        assert!(TARGET_JS.contains("nova-media:"));
    }

    #[test]
    fn auth_check_covers_shadow_roots_and_nested_frames() {
        assert!(AUTH_JS.contains("shadowRoot"));
        assert!(AUTH_JS.contains("iframe,frame"));
        assert!(AUTH_JS.contains("contentDocument"));
        assert!(AUTH_JS.contains("visitDocument"));
        assert!(AUTH_JS.contains("visitRoot"));
        assert!(TARGET_JS.contains("visitAuthDoc"));
        assert!(TARGET_JS.contains("shadowRoot"));
        assert!(
            !AUTH_JS.starts_with("() => !!document.querySelector("),
            "auth must walk shadow roots and nested frames, not one document querySelector"
        );
        let tree = json!({
            "frame": {"id":"root","url":"https://nova.ardabot.ai/appliance"},
            "childFrames": [{
                "frame": {"id":"media","url":"https://www.youtube.com/embed/abcdefghijk"},
                "childFrames": [{
                    "frame": {"id":"signin","url":"https://accounts.google.com/ServiceLogin"},
                    "childFrames": []
                }]
            }]
        });
        assert_eq!(
            descendant_frame_ids(&tree, "media"),
            vec!["media".to_string(), "signin".to_string()]
        );
        assert_eq!(
            descendant_frame_ids(&tree, "signin"),
            vec!["signin".to_string()]
        );
        assert_eq!(
            descendant_frame_ids(&tree, "root"),
            vec![
                "root".to_string(),
                "media".to_string(),
                "signin".to_string()
            ]
        );
    }
}
