//! Conversations with a language model that the player pays for.
//!
//! An answer can take minutes, so these requests do not wait for the chess sites, and the chess
//! sites do not wait for them.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::io::{self, BufRead, BufReader, Read};
use std::ops::ControlFlow;
use std::time::Duration;

use reqwest::header::ACCEPT;
use reqwest::{Client, RequestBuilder, Response};
use serde_json::{Value, json};
use tokio::runtime::Runtime;

use super::{REQUEST_TIMEOUT, origin};

const ANSWER_TIMEOUT: Duration = Duration::from_mins(15);
/// How long a stop can go unnoticed while the provider is silent.
const STOP_CHECK: Duration = Duration::from_millis(100);
const MAX_ANSWER_BYTES: u64 = 16 << 20;
const MAX_LIST_BYTES: u64 = 4 << 20;
const MAX_ERROR_BYTES: u64 = 64 << 10;
const MAX_ERROR_CHARACTERS: usize = 300;
const ANTHROPIC_VERSION: &str = "2026-10-21";
/// What the model thinks counts too, so a short limit would cut answers off.
const ANTHROPIC_ANSWER_TOKENS: u32 = 32_000;
/// The player pays for each round, so a model that only looks things up must come to an end.
const MAX_ROUNDS: usize = 16;

/// A company whose models the player can use with an account of their own.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AssistantProvider {
    /// Claude, through the Messages API.
    Anthropic,
    /// GPT, through the Responses API.
    OpenAi,
}

/// The key that lets this device spend the player's credit.
///
/// It has no text form, so it cannot slip into a message or a log.
///
/// ```compile_fail
/// let key = zobrist_online::ApiKey::new("sample").unwrap();
/// println!("{key:?}");
/// ```
#[derive(Clone)]
pub struct ApiKey(String);

impl ApiKey {
    /// Accepts what a provider can have issued: visible ASCII without a space inside.
    #[must_use]
    pub fn new(typed: &str) -> Option<Self> {
        let key = typed.trim();
        (!key.is_empty() && key.len() <= 1024 && key.bytes().all(|byte| byte.is_ascii_graphic()))
            .then(|| Self(key.to_owned()))
    }

    /// The key itself, for the key store of the system and for nothing else.
    #[must_use]
    pub fn secret(&self) -> &str {
        &self.0
    }
}

/// A model that the player's account can use.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssistantModel {
    /// What a request calls the model.
    pub id: String,
    /// What the provider calls it.
    pub name: String,
}

/// A question that has an answer, both as the player saw them.
#[derive(Clone, Copy, Debug)]
pub struct AnsweredQuestion<'a> {
    /// What the player asked.
    pub question: &'a str,
    /// What the model wrote.
    pub answer: &'a str,
}

/// Something that the model may look up before it answers.
#[derive(Clone, Debug)]
pub struct AssistantTool {
    /// What the model calls it.
    pub name: &'static str,
    /// When to use it and what it holds.
    pub description: String,
    /// What the model has to say with it.
    pub input: AssistantInput,
}

/// What a lookup takes from the model.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AssistantInput {
    /// Nothing, because there is only the whole.
    Nothing,
    /// One of these parts.
    Part(Vec<String>),
    /// Any text.
    Text,
}

/// What the model gets to read before it answers.
#[derive(Clone, Copy, Debug)]
pub struct AssistantQuestion<'a> {
    /// The words of the app, which rank above everything else.
    pub instructions: &'a str,
    /// What the model may look up.
    pub tools: &'a [AssistantTool],
    /// The conversation so far.
    pub earlier: &'a [AnsweredQuestion<'a>],
    /// What the player asks now.
    pub question: &'a str,
}

/// What the model wants to look up.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssistantLookup {
    /// The name of the tool, as the model wrote it.
    pub tool: String,
    /// The part or the text, if the model gave one.
    pub input: Option<String>,
}

/// What the provider counts for an answer, over all its rounds.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct AssistantUsage {
    /// Tokens that the model read, whether the provider had them in its cache or not.
    pub read: u64,
    /// Tokens that the model wrote, its thoughts included.
    pub written: u64,
}

/// Why there is no answer, or only the start of one.
#[derive(Debug, Eq, PartialEq)]
pub enum AssistantError {
    /// The provider does not accept the key.
    KeyRefused,
    /// No connection, or no answer in time.
    Unreachable,
    /// The connection ended in the middle of the answer.
    Interrupted,
    /// The model declined to answer.
    Declined,
    /// The answer reached the longest length that the model may write.
    CutOff,
    /// The model looked things up again and again.
    Lost,
    /// The provider gave this reason.
    Provider(String),
}

impl std::fmt::Display for AssistantError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::KeyRefused => "The provider does not accept this API key.",
            Self::Unreachable => {
                "Could not reach the provider. Check your connection and try again."
            }
            Self::Interrupted => "The connection ended before the answer was complete.",
            Self::Declined => "The model declined to answer this.",
            Self::CutOff => "The answer reached the longest length this model may write.",
            Self::Lost => "The model kept looking things up and did not answer.",
            Self::Provider(reason) => reason,
        })
    }
}

impl std::error::Error for AssistantError {}

impl From<AssistantError> for std::io::Error {
    fn from(error: AssistantError) -> Self {
        Self::other(error)
    }
}

/// The models of the account that can hold a conversation, newest first.
/// The answer also proves that the provider accepts the key.
pub fn list_assistant_models(
    provider: AssistantProvider,
    key: &ApiKey,
) -> Result<Vec<AssistantModel>, AssistantError> {
    let path = match provider {
        AssistantProvider::Anthropic => "/v1/models?limit=1000",
        AssistantProvider::OpenAi => "/v1/models",
    };
    let runtime = runtime()?;
    let request = client()?.get(format!("{}{path}", host(provider)?));
    let request = request.timeout(REQUEST_TIMEOUT);
    let response = send(&runtime, request, provider, key, &|| false)?;
    let list: Value = serde_json::from_reader(response.take(MAX_LIST_BYTES))
        .map_err(|_| AssistantError::Interrupted)?;
    Ok(read_models(provider, &list))
}

/// Asks the model and hands over its answer piece by piece, until it is complete or
/// `on_text` breaks off, which closes the connection. While the provider is silent, `on_text`
/// gets empty text, so that a player who stops then does not pay for the rest. The model reads
/// what `look_up` returns. `usage` grows with each round, also when the answer fails later.
pub fn ask_assistant(
    provider: AssistantProvider,
    key: &ApiKey,
    model: &str,
    question: &AssistantQuestion<'_>,
    usage: &mut AssistantUsage,
    mut look_up: impl FnMut(&AssistantLookup) -> String,
    mut on_text: impl FnMut(&str) -> ControlFlow<()>,
) -> Result<(), AssistantError> {
    let broken_off = Cell::new(false);
    let on_text = RefCell::new(|text: &str| {
        let flow = on_text(text);
        broken_off.set(flow.is_break());
        flow
    });
    let stopped = || on_text.borrow_mut()("").is_break();
    let (path, mut body) = question_body(provider, model, question);
    let address = format!("{}{path}", host(provider)?);
    let runtime = runtime()?;
    let client = client()?;
    let mut spoken = false;
    for _ in 0..MAX_ROUNDS {
        let request = client
            .post(&address)
            .timeout(ANSWER_TIMEOUT)
            .header(ACCEPT, "text/event-stream")
            .header("content-type", "application/json")
            .body(body.to_string());
        // What the model writes after a lookup starts a new paragraph.
        let mut gap = spoken;
        let round = send(&runtime, request, provider, key, &stopped).and_then(|response| {
            let stream = BufReader::new(response.take(MAX_ANSWER_BYTES));
            read_answer(provider, key, stream, usage, |text| {
                let mut on_text = on_text.borrow_mut();
                if text.is_empty() {
                    return on_text(text);
                }
                spoken = true;
                if std::mem::take(&mut gap) {
                    on_text("\n\n")?;
                }
                on_text(text)
            })
        });
        if broken_off.get() {
            return Ok(());
        }
        let round = round?;
        let lookups = lookups(provider, &round);
        if lookups.is_empty() {
            return Ok(());
        }
        let results = lookups
            .iter()
            .map(|(call, lookup)| (call.as_str(), look_up(lookup)))
            .collect();
        add_round(provider, &mut body, round, results);
    }
    Err(AssistantError::Lost)
}

fn host(provider: AssistantProvider) -> Result<String, AssistantError> {
    origin(match provider {
        AssistantProvider::Anthropic => "https://api.anthropic.com",
        AssistantProvider::OpenAi => "https://api.openai.com",
    })
    .map_err(|_| AssistantError::Unreachable)
}

fn client() -> Result<Client, AssistantError> {
    let client = Client::builder()
        .user_agent("zobrist")
        .connect_timeout(REQUEST_TIMEOUT)
        // A redirect would carry the key to another address.
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never());
    #[cfg(feature = "fixture")]
    let client = client.no_proxy();
    client.build().map_err(|_| AssistantError::Unreachable)
}

/// Drives one request. The blocking client could not leave a request before the provider sends
/// something.
fn runtime() -> Result<Runtime, AssistantError> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| AssistantError::Unreachable)
}

/// Waits for the next step of a request, but not beyond a stop.
fn wait<T>(
    runtime: &Runtime,
    stopped: &impl Fn() -> bool,
    step: impl Future<Output = reqwest::Result<T>>,
) -> io::Result<T> {
    runtime.block_on(async {
        let mut step = std::pin::pin!(step);
        loop {
            match tokio::time::timeout(STOP_CHECK, step.as_mut()).await {
                Ok(result) => return result.map_err(io::Error::other),
                Err(_) if stopped() => return Err(io::Error::other("Stopped.")),
                Err(_) => {}
            }
        }
    })
}

/// The body of a response, readable until the player stops.
struct Body<'a, S> {
    runtime: &'a Runtime,
    stopped: &'a S,
    response: Response,
    arrived: VecDeque<u8>,
}

impl<S: Fn() -> bool> Read for Body<'_, S> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        while self.arrived.is_empty() {
            match wait(self.runtime, self.stopped, self.response.chunk())? {
                Some(piece) => self.arrived.extend(piece),
                None => break,
            }
        }
        self.arrived.read(buffer)
    }
}

fn send<'a, S: Fn() -> bool>(
    runtime: &'a Runtime,
    request: RequestBuilder,
    provider: AssistantProvider,
    key: &ApiKey,
    stopped: &'a S,
) -> Result<Body<'a, S>, AssistantError> {
    let request = match provider {
        AssistantProvider::Anthropic => request
            .header("anthropic-version", ANTHROPIC_VERSION)
            .header("x-api-key", key.secret()),
        AssistantProvider::OpenAi => request.bearer_auth(key.secret()),
    };
    // The request starts its clock right away, which only works inside the runtime.
    let response = wait(runtime, stopped, async { request.send().await })
        .map_err(|_| AssistantError::Unreachable)?;
    let status = response.status();
    let response = Body {
        runtime,
        stopped,
        response,
        arrived: VecDeque::new(),
    };
    if status.is_success() {
        return Ok(response);
    }
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(AssistantError::KeyRefused);
    }
    // Without a readable body the error still has a status.
    let body: Value = serde_json::from_reader(response.take(MAX_ERROR_BYTES)).unwrap_or_default();
    Err(reason(&body["error"], key).unwrap_or_else(|| {
        AssistantError::Provider(format!(
            "The provider answered with error {}. Try again later.",
            status.as_u16()
        ))
    }))
}

/// The provider's own words, such as that the credit is used up.
fn reason(error: &Value, key: &ApiKey) -> Option<AssistantError> {
    let message = error["message"].as_str()?.trim();
    if message.is_empty() || message.contains(key.secret()) {
        return None;
    }
    let mut short: String = message.chars().take(MAX_ERROR_CHARACTERS).collect();
    if short.len() < message.len() {
        short.push('…');
    }
    Some(AssistantError::Provider(short))
}

fn read_models(provider: AssistantProvider, list: &Value) -> Vec<AssistantModel> {
    let mut models: Vec<_> = list["data"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|model| {
            let id = model["id"].as_str()?;
            match provider {
                AssistantProvider::Anthropic => {
                    let name = model["display_name"].as_str().unwrap_or(id);
                    // The dates have one format, so their text sorts like the time.
                    let created = model["created_at"].as_str().unwrap_or_default().to_owned();
                    Some((created, id, name))
                }
                AssistantProvider::OpenAi => converses(id).then(|| {
                    let created = model["created"].as_u64().unwrap_or_default();
                    (format!("{created:020}"), id, id)
                }),
            }
        })
        .collect();
    models.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(right.1)));
    models
        .into_iter()
        .map(|(_, id, name)| AssistantModel {
            id: id.to_owned(),
            name: name.to_owned(),
        })
        .collect()
}

/// `OpenAI` lists the models for speech, pictures and search under the same address and says
/// nothing about their purpose except in the name.
fn converses(id: &str) -> bool {
    id.starts_with("gpt-")
        && ![
            "audio",
            "codex",
            "image",
            "instruct",
            "live",
            "realtime",
            "search",
            "transcribe",
            "tts",
        ]
        .iter()
        .any(|purpose| id.split('-').any(|part| part == *purpose))
}

fn question_body(
    provider: AssistantProvider,
    model: &str,
    question: &AssistantQuestion<'_>,
) -> (&'static str, Value) {
    let mut messages: Vec<_> = question
        .earlier
        .iter()
        .flat_map(|turn| {
            [
                json!({"role": "user", "content": turn.question}),
                json!({"role": "assistant", "content": turn.answer}),
            ]
        })
        .collect();
    messages.push(json!({"role": "user", "content": question.question}));
    let tools = question.tools.iter().map(|tool| {
        let (properties, required) = match &tool.input {
            AssistantInput::Nothing => (json!({}), json!([])),
            AssistantInput::Part(parts) => (
                json!({"part": {"type": "string", "enum": parts}}),
                json!(["part"]),
            ),
            AssistantInput::Text => (json!({"text": {"type": "string"}}), json!(["text"])),
        };
        let input = json!({"type": "object", "properties": properties, "required": required,
            "additionalProperties": false});
        match provider {
            AssistantProvider::Anthropic => json!({
                "name": tool.name, "description": tool.description, "input_schema": input,
            }),
            AssistantProvider::OpenAi => json!({
                "type": "function", "name": tool.name, "description": tool.description,
                "parameters": input,
            }),
        }
    });
    let tools: Vec<_> = tools.collect();
    match provider {
        AssistantProvider::Anthropic => (
            "/v1/messages",
            json!({
                "model": model,
                "max_tokens": ANTHROPIC_ANSWER_TOKENS,
                "stream": true,
                // Each round repeats the ones before it, and this makes the repetition cheap.
                // OpenAI does the same without being asked.
                "cache_control": {"type": "ephemeral"},
                "system": question.instructions,
                "tools": tools,
                "messages": messages,
            }),
        ),
        AssistantProvider::OpenAi => (
            "/v1/responses",
            json!({
                "model": model,
                "stream": true,
                "store": false,
                "instructions": question.instructions,
                "tools": tools,
                "input": messages,
            }),
        ),
    }
}

/// The lookups that the model asks for, each with the provider's name for the call.
fn lookups(provider: AssistantProvider, round: &[Value]) -> Vec<(String, AssistantLookup)> {
    let (kind, call) = match provider {
        AssistantProvider::Anthropic => ("tool_use", "id"),
        AssistantProvider::OpenAi => ("function_call", "call_id"),
    };
    round
        .iter()
        .filter(|item| item["type"] == kind)
        .map(|item| {
            // OpenAI writes the input as text. What is no JSON says nothing.
            let input = item["arguments"].as_str().map_or_else(
                || item["input"].clone(),
                |text| serde_json::from_str(text).unwrap_or_default(),
            );
            let lookup = AssistantLookup {
                tool: item["name"].as_str().unwrap_or_default().to_owned(),
                input: input["part"]
                    .as_str()
                    .or_else(|| input["text"].as_str())
                    .map(str::to_owned),
            };
            (item[call].as_str().unwrap_or_default().to_owned(), lookup)
        })
        .collect()
}

/// Both providers want the model's own words and thoughts back unchanged, with the results behind.
fn add_round(
    provider: AssistantProvider,
    body: &mut Value,
    round: Vec<Value>,
    results: Vec<(&str, String)>,
) {
    let results = results.into_iter();
    let (field, added) = match provider {
        AssistantProvider::Anthropic => {
            let results: Vec<_> = results
                .map(|(call, text)| {
                    json!({"type": "tool_result", "tool_use_id": call, "content": text})
                })
                .collect();
            (
                "messages",
                vec![
                    json!({"role": "assistant", "content": round}),
                    json!({"role": "user", "content": results}),
                ],
            )
        }
        AssistantProvider::OpenAi => {
            let results = results.map(
                |(call, text)| json!({"type": "function_call_output", "call_id": call, "output": text}),
            );
            ("input", round.into_iter().chain(results).collect())
        }
    };
    if let Some(messages) = body[field].as_array_mut() {
        messages.extend(added);
    }
}

enum Step<'a> {
    Text(&'a str),
    Complete,
    Failed(AssistantError),
    Other,
}

/// Returns everything that the model wrote in this round, in the provider's own form. After a
/// stop there is nothing to go on with.
fn read_answer(
    provider: AssistantProvider,
    key: &ApiKey,
    stream: impl BufRead,
    usage: &mut AssistantUsage,
    mut on_text: impl FnMut(&str) -> ControlFlow<()>,
) -> Result<Vec<Value>, AssistantError> {
    let mut round = Vec::new();
    for line in stream.lines() {
        let line = line.map_err(|_| AssistantError::Interrupted)?;
        // Both providers write each event as one line of data and repeat its name inside.
        let Some(data) = line.strip_prefix("data:") else {
            continue;
        };
        let event: Value = serde_json::from_str(data).map_err(|_| AssistantError::Interrupted)?;
        collect(&mut round, provider, &event);
        count(usage, &event);
        let step = match provider {
            AssistantProvider::Anthropic => anthropic_step(&event, key),
            AssistantProvider::OpenAi => openai_step(&event, key),
        };
        let text = match step {
            Step::Text(text) => text,
            Step::Other => "",
            Step::Complete => return Ok(round),
            Step::Failed(error) => return Err(error),
        };
        if on_text(text).is_break() {
            return Ok(Vec::new());
        }
    }
    Err(AssistantError::Interrupted)
}

fn collect(round: &mut Vec<Value>, provider: AssistantProvider, event: &Value) {
    match (provider, event["type"].as_str()) {
        (AssistantProvider::Anthropic, Some("content_block_start")) => {
            round.push(event["content_block"].clone());
        }
        (AssistantProvider::Anthropic, Some("content_block_delta")) => {
            let Some(block) = round.last_mut() else {
                return;
            };
            let delta = &event["delta"];
            for field in ["text", "thinking", "signature"] {
                if let Some(more) = delta[field].as_str() {
                    append(&mut block[field], more);
                }
            }
            if let Some(more) = delta["partial_json"].as_str() {
                // The input starts as an empty object and arrives as text.
                if block["input"].is_object() {
                    block["input"] = json!("");
                }
                append(&mut block["input"], more);
            }
        }
        (AssistantProvider::Anthropic, Some("content_block_stop")) => {
            if let Some(block) = round.last_mut()
                && let Some(text) = block["input"].as_str()
            {
                // The provider takes only an object back.
                let input = serde_json::from_str(text).ok().filter(Value::is_object);
                block["input"] = input.unwrap_or_else(|| json!({}));
            }
        }
        (AssistantProvider::OpenAi, Some("response.output_item.done")) => {
            round.push(event["item"].clone());
        }
        _ => {}
    }
}

/// Each provider reports what a round read and wrote once, in fields that the other lacks.
fn count(usage: &mut AssistantUsage, event: &Value) {
    let tokens = |fields: &Value, names: &[&str]| -> u64 {
        names.iter().filter_map(|name| fields[name].as_u64()).sum()
    };
    let read = [
        "input_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
    ];
    match event["type"].as_str() {
        Some("message_start") => usage.read += tokens(&event["message"]["usage"], &read),
        Some("message_delta") => usage.written += tokens(&event["usage"], &["output_tokens"]),
        Some("response.completed" | "response.incomplete") => {
            let counted = &event["response"]["usage"];
            usage.read += tokens(counted, &["input_tokens"]);
            usage.written += tokens(counted, &["output_tokens"]);
        }
        _ => {}
    }
}

fn append(field: &mut Value, more: &str) {
    let mut text = field.as_str().unwrap_or_default().to_owned();
    text.push_str(more);
    *field = Value::String(text);
}

fn failed(error: &Value, key: &ApiKey) -> Step<'static> {
    Step::Failed(reason(error, key).unwrap_or(AssistantError::Interrupted))
}

fn anthropic_step<'a>(event: &'a Value, key: &ApiKey) -> Step<'a> {
    match event["type"].as_str() {
        Some("content_block_delta") => event["delta"]["text"]
            .as_str()
            .map_or(Step::Other, Step::Text),
        Some("message_delta") => match event["delta"]["stop_reason"].as_str() {
            Some("refusal") => Step::Failed(AssistantError::Declined),
            Some("max_tokens" | "model_context_window_exceeded") => {
                Step::Failed(AssistantError::CutOff)
            }
            _ => Step::Other,
        },
        Some("message_stop") => Step::Complete,
        Some("error") => failed(&event["error"], key),
        _ => Step::Other,
    }
}

fn openai_step<'a>(event: &'a Value, key: &ApiKey) -> Step<'a> {
    match event["type"].as_str() {
        // A refusal is a sentence that the model wrote for the player.
        Some("response.output_text.delta" | "response.refusal.delta") => {
            event["delta"].as_str().map_or(Step::Other, Step::Text)
        }
        Some("response.completed") => Step::Complete,
        Some("response.incomplete") => Step::Failed(
            match event["response"]["incomplete_details"]["reason"].as_str() {
                Some("content_filter") => AssistantError::Declined,
                _ => AssistantError::CutOff,
            },
        ),
        Some("response.failed") => failed(&event["response"]["error"], key),
        Some("error") => failed(event, key),
        _ => Step::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> ApiKey {
        ApiKey::new("sample-key").unwrap()
    }

    fn read(
        provider: AssistantProvider,
        stream: &str,
    ) -> (String, Result<Vec<Value>, AssistantError>) {
        let mut answer = String::new();
        let mut usage = AssistantUsage::default();
        let end = read_answer(provider, &key(), stream.as_bytes(), &mut usage, |text| {
            answer.push_str(text);
            ControlFlow::Continue(())
        });
        (answer, end)
    }

    #[test]
    fn a_key_is_one_visible_word() {
        assert_eq!(ApiKey::new(" sample-key\n").unwrap().secret(), "sample-key");
        for typed in ["", "  ", "two words", "line\nbreak", "schlüssel"] {
            assert!(ApiKey::new(typed).is_none(), "{typed:?}");
        }
    }

    #[test]
    fn anthropic_streams_text_and_keeps_its_thinking_out() {
        let stream = r#"event: message_start
data: {"type":"message_start","message":{"id":"msg_1","type":"message","content":[]}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Hidden"}}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"The pin "}}

event: ping
data: {"type":"ping"}

event: content_block_delta
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"wins a piece."}}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}

event: message_stop
data: {"type":"message_stop"}
"#;
        assert_eq!(
            read(AssistantProvider::Anthropic, stream),
            ("The pin wins a piece.".to_owned(), Ok(vec![]))
        );
    }

    #[test]
    fn openai_streams_text_until_the_response_is_complete() {
        let stream = r#"event: response.created
data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}

event: response.output_text.delta
data: {"type":"response.output_text.delta","item_id":"msg_1","delta":"The pin "}

event: response.output_text.delta
data: {"type":"response.output_text.delta","item_id":"msg_1","delta":"wins a piece."}

event: response.output_text.done
data: {"type":"response.output_text.done","item_id":"msg_1","text":"The pin wins a piece."}

event: response.completed
data: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}
"#;
        assert_eq!(
            read(AssistantProvider::OpenAi, stream),
            ("The pin wins a piece.".to_owned(), Ok(vec![]))
        );
    }

    #[test]
    fn both_providers_say_how_much_the_model_read_and_wrote() {
        let mut usage = AssistantUsage::default();
        for event in [
            json!({"type": "message_start", "message": {"usage": {
                "input_tokens": 3, "cache_creation_input_tokens": 200,
                "cache_read_input_tokens": 1000, "output_tokens": 1
            }}}),
            json!({"type": "message_delta", "usage": {"output_tokens": 12}}),
        ] {
            count(&mut usage, &event);
        }
        assert_eq!((usage.read, usage.written), (1203, 12));
        // OpenAI counts what its cache held as part of the input.
        let event = json!({"type": "response.completed", "response": {"usage": {
            "input_tokens": 500, "input_tokens_details": {"cached_tokens": 400},
            "output_tokens": 20
        }}});
        count(&mut usage, &event);
        assert_eq!((usage.read, usage.written), (1703, 32));
    }

    #[test]
    fn a_stop_takes_effect_while_the_model_still_thinks() {
        let stream = r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Hidden"}}
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Late."}}
"#;
        let mut heard = Vec::new();
        let end = read_answer(
            AssistantProvider::Anthropic,
            &key(),
            stream.as_bytes(),
            &mut AssistantUsage::default(),
            |text| {
                heard.push(text.to_owned());
                ControlFlow::Break(())
            },
        );
        assert_eq!((heard, end), (vec![String::new()], Ok(vec![])));
    }

    #[test]
    fn an_answer_that_ends_early_says_why() {
        use AssistantProvider::{Anthropic, OpenAi};
        let provider = |text: &str| AssistantError::Provider(text.to_owned());
        for (from, event, error) in [
            (
                Anthropic,
                r#"{"type":"message_delta","delta":{"stop_reason":"refusal"}}"#,
                AssistantError::Declined,
            ),
            (
                Anthropic,
                r#"{"type":"message_delta","delta":{"stop_reason":"max_tokens"}}"#,
                AssistantError::CutOff,
            ),
            (
                Anthropic,
                r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
                provider("Overloaded"),
            ),
            (
                OpenAi,
                r#"{"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}"#,
                AssistantError::CutOff,
            ),
            (
                OpenAi,
                r#"{"type":"response.incomplete","response":{"incomplete_details":{"reason":"content_filter"}}}"#,
                AssistantError::Declined,
            ),
            (
                OpenAi,
                r#"{"type":"response.failed","response":{"error":{"code":"server_error","message":"Try later."}}}"#,
                provider("Try later."),
            ),
            (
                OpenAi,
                r#"{"type":"error","code":"server_error","message":"Try later."}"#,
                provider("Try later."),
            ),
            (
                OpenAi,
                r#"{"type":"response.created"}"#,
                AssistantError::Interrupted,
            ),
            (Anthropic, "{", AssistantError::Interrupted),
        ] {
            assert_eq!(
                read(from, &format!("data: {event}\n\n")),
                (String::new(), Err(error)),
                "{event}"
            );
        }
    }

    #[test]
    fn a_reason_from_the_provider_never_repeats_the_key() {
        let shown = |message: &str| reason(&json!({ "message": message }), &key());
        assert_eq!(
            shown("Your credit balance is too low."),
            Some(AssistantError::Provider(
                "Your credit balance is too low.".to_owned()
            ))
        );
        assert_eq!(shown("Unknown key sample-key."), None);
        assert_eq!(shown(" "), None);
        assert_eq!(
            shown(&"é".repeat(301)),
            Some(AssistantError::Provider(format!("{}…", "é".repeat(300))))
        );
    }

    #[test]
    fn models_come_newest_first_and_only_if_they_converse() {
        let model = |id: &str, name: &str| AssistantModel {
            id: id.to_owned(),
            name: name.to_owned(),
        };
        assert_eq!(
            read_models(
                AssistantProvider::Anthropic,
                &json!({"data": [
                    {"id": "claude-old", "display_name": "Claude Old", "created_at": "2025-10-15T00:00:00Z"},
                    {"id": "claude-new", "display_name": "Claude New", "created_at": "2026-11-20T00:00:00Z"},
                ]})
            ),
            [
                model("claude-new", "Claude New"),
                model("claude-old", "Claude Old")
            ]
        );
        assert_eq!(
            read_models(
                AssistantProvider::OpenAi,
                &json!({"data": [
                    {"id": "gpt-5", "created": 1_754_000_000},
                    {"id": "gpt-6-mini", "created": 1_790_000_000},
                    {"id": "gpt-image-2", "created": 1_790_000_001},
                    {"id": "gpt-6-realtime", "created": 1_790_000_002},
                    {"id": "gpt-4o-mini-tts", "created": 1_740_000_000},
                    {"id": "text-embedding-3-small", "created": 1_705_000_000},
                ]})
            ),
            [model("gpt-6-mini", "gpt-6-mini"), model("gpt-5", "gpt-5")]
        );
    }

    #[test]
    fn a_question_carries_the_conversation_and_asks_openai_not_to_store_it() {
        let earlier = [AnsweredQuestion {
            question: "What is a pin?",
            answer: "A piece that cannot move.",
        }];
        let question = AssistantQuestion {
            instructions: "Be brief.",
            tools: &[
                AssistantTool {
                    name: "read_setup",
                    description: "The setup.".to_owned(),
                    input: AssistantInput::Nothing,
                },
                AssistantTool {
                    name: "read_guide",
                    description: "The guide.".to_owned(),
                    input: AssistantInput::Part(vec!["Board".to_owned(), "Files".to_owned()]),
                },
                AssistantTool {
                    name: "send_request",
                    description: "A request.".to_owned(),
                    input: AssistantInput::Text,
                },
            ],
            earlier: &earlier,
            question: "And a skewer?",
        };
        let messages = json!([
            {"role": "user", "content": "What is a pin?"},
            {"role": "assistant", "content": "A piece that cannot move."},
            {"role": "user", "content": "And a skewer?"},
        ]);
        let whole = json!({"type": "object", "properties": {}, "required": [],
            "additionalProperties": false});
        let part = json!({"type": "object",
            "properties": {"part": {"type": "string", "enum": ["Board", "Files"]}},
            "required": ["part"], "additionalProperties": false});
        let text = json!({"type": "object", "properties": {"text": {"type": "string"}},
            "required": ["text"], "additionalProperties": false});
        assert_eq!(
            question_body(AssistantProvider::Anthropic, "m", &question),
            (
                "/v1/messages",
                json!({"model": "m", "max_tokens": 32_000, "stream": true,
                    "cache_control": {"type": "ephemeral"}, "system": "Be brief.",
                    "tools": [
                        {"name": "read_setup", "description": "The setup.", "input_schema": whole},
                        {"name": "read_guide", "description": "The guide.", "input_schema": part},
                        {"name": "send_request", "description": "A request.", "input_schema": text},
                    ],
                    "messages": messages})
            )
        );
        assert_eq!(
            question_body(AssistantProvider::OpenAi, "m", &question),
            (
                "/v1/responses",
                json!({"model": "m", "stream": true, "store": false,
                    "instructions": "Be brief.",
                    "tools": [
                        {"type": "function", "name": "read_setup",
                            "description": "The setup.", "parameters": whole},
                        {"type": "function", "name": "read_guide",
                            "description": "The guide.", "parameters": part},
                        {"type": "function", "name": "send_request",
                            "description": "A request.", "parameters": text},
                    ],
                    "input": messages})
            )
        );
    }

    #[test]
    fn a_lookup_goes_back_with_everything_the_model_wrote_before_it() {
        let guide = AssistantLookup {
            tool: "read_guide".to_owned(),
            input: Some("Files".to_owned()),
        };
        let setup = AssistantLookup {
            tool: "read_setup".to_owned(),
            input: None,
        };
        let anthropic = r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Files, "}}
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"then."}}
data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"Eq="}}
data: {"type":"content_block_stop","index":0}
data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}
data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Let me look."}}
data: {"type":"content_block_stop","index":1}
data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_guide","input":{}}}
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":""}}
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"part\": \"Fi"}}
data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"les\"}"}}
data: {"type":"content_block_stop","index":2}
data: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"toolu_2","name":"read_setup","input":{}}}
data: {"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":""}}
data: {"type":"content_block_stop","index":3}
data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}
data: {"type":"message_stop"}
"#;
        let openai = r#"data: {"type":"response.output_item.added","item":{"type":"function_call","name":"read_guide","arguments":""}}
data: {"type":"response.output_item.done","item":{"type":"reasoning","id":"rs_1","encrypted_content":"gAAA"}}
data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read_guide","arguments":"{\"part\":\"Files\"}"}}
data: {"type":"response.output_item.done","item":{"type":"function_call","id":"fc_2","call_id":"call_2","name":"read_setup","arguments":"{}"}}
data: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}
"#;
        for (provider, stream, calls, field, expected) in [
            (
                AssistantProvider::Anthropic,
                anthropic,
                ["toolu_1", "toolu_2"],
                "messages",
                json!([
                    {"role": "assistant", "content": [
                        {"type": "thinking", "thinking": "Files, then.", "signature": "Eq="},
                        {"type": "text", "text": "Let me look."},
                        {"type": "tool_use", "id": "toolu_1", "name": "read_guide",
                            "input": {"part": "Files"}},
                        {"type": "tool_use", "id": "toolu_2", "name": "read_setup", "input": {}},
                    ]},
                    {"role": "user", "content": [
                        {"type": "tool_result", "tool_use_id": "toolu_1", "content": "one"},
                        {"type": "tool_result", "tool_use_id": "toolu_2", "content": "two"},
                    ]},
                ]),
            ),
            (
                AssistantProvider::OpenAi,
                openai,
                ["call_1", "call_2"],
                "input",
                json!([
                    {"type": "reasoning", "id": "rs_1", "encrypted_content": "gAAA"},
                    {"type": "function_call", "id": "fc_1", "call_id": "call_1",
                        "name": "read_guide", "arguments": "{\"part\":\"Files\"}"},
                    {"type": "function_call", "id": "fc_2", "call_id": "call_2",
                        "name": "read_setup", "arguments": "{}"},
                    {"type": "function_call_output", "call_id": "call_1", "output": "one"},
                    {"type": "function_call_output", "call_id": "call_2", "output": "two"},
                ]),
            ),
        ] {
            let round = read(provider, stream).1.unwrap();
            assert_eq!(
                lookups(provider, &round),
                [
                    (calls[0].to_owned(), guide.clone()),
                    (calls[1].to_owned(), setup.clone())
                ]
            );
            let mut body = json!({field: []});
            let results = vec![(calls[0], "one".to_owned()), (calls[1], "two".to_owned())];
            add_round(provider, &mut body, round, results);
            assert_eq!(body[field], expected);
        }
    }

    #[test]
    fn a_text_that_the_model_writes_arrives_as_it_is() {
        let round = [
            json!({"type": "tool_use", "id": "toolu_1", "name": "send_request",
                "input": {"text": "{\"type\": \"ListDatabases\"}"}}),
        ];
        assert_eq!(
            lookups(AssistantProvider::Anthropic, &round),
            [(
                "toolu_1".to_owned(),
                AssistantLookup {
                    tool: "send_request".to_owned(),
                    input: Some("{\"type\": \"ListDatabases\"}".to_owned()),
                }
            )]
        );
    }

    // Without this feature, a build cannot reach a provider that stands in for the real ones.
    #[cfg(feature = "fixture")]
    mod provider {
        use std::io::Write as _;
        use std::net::{TcpListener, TcpStream};
        use std::process::Command;

        use super::*;

        const CHILD: &str = "ZOBRIST_ASSISTANT_TEST_CHILD";

        type TestResult = Result<(), Box<dyn std::error::Error>>;

        /// Asks a provider that sends `start` and then nothing more, and stops at the second sign
        /// of life. Fails unless the connection closes long before the answer would time out.
        fn stop_after(start: &[u8]) -> TestResult {
            if std::env::var_os(CHILD).is_some() {
                let mut heard = 0;
                let end = ask_assistant(
                    AssistantProvider::OpenAi,
                    &key(),
                    "m",
                    &AssistantQuestion {
                        instructions: "Be brief.",
                        tools: &[],
                        earlier: &[],
                        question: "What is a pin?",
                    },
                    &mut AssistantUsage::default(),
                    |_| String::new(),
                    |text| {
                        assert_eq!(text, "");
                        heard += 1;
                        if heard < 2 {
                            ControlFlow::Continue(())
                        } else {
                            ControlFlow::Break(())
                        }
                    },
                );
                assert_eq!((heard, end), (2, Ok(())));
                return Ok(());
            }
            // Only the child uses the fixture port, so concurrent tests keep their own origin.
            let provider = TcpListener::bind(("127.0.0.1", 0))?;
            let port = provider.local_addr()?.port();
            let thread = std::thread::current();
            let test_name = thread.name().ok_or("Missing test name")?;
            let mut child = Command::new(std::env::current_exe()?)
                .args(["--exact", test_name])
                .env(CHILD, "1")
                .env("ZOBRIST_TEST_EXPORT_PORT", port.to_string())
                .spawn()?;
            let (mut connection, _) = provider.accept()?;
            let closed = closes_after(&mut connection, start);
            drop(connection);
            let status = child.wait()?;
            closed?;
            assert!(status.success());
            Ok(())
        }

        fn closes_after(connection: &mut TcpStream, start: &[u8]) -> TestResult {
            let mut request = Vec::new();
            while !request.ends_with(b"}") {
                let mut piece = [0; 4096];
                let length = connection.read(&mut piece)?;
                request.extend_from_slice(&piece[..length]);
            }
            connection.write_all(start)?;
            connection.set_read_timeout(Some(Duration::from_secs(10)))?;
            assert_eq!(connection.read(&mut [0; 1])?, 0, "more than one request");
            Ok(())
        }

        #[test]
        fn a_stop_closes_the_connection_while_the_model_thinks_in_silence() -> TestResult {
            stop_after(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n\
                data: {\"type\":\"response.created\"}\n\n",
            )
        }

        #[test]
        fn a_stop_closes_the_connection_before_the_provider_has_answered() -> TestResult {
            stop_after(b"")
        }
    }
}
