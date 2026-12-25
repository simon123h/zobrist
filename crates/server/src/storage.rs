//! One folder per account. It holds the record of the account and everything the account stores.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;

use crate::log::{Event, Log};

const RECORD: &str = "account.json";
const INVITED: &str = "invited.json";
/// The invitations in `INVITED` that follow the plan. Servers from before the plans had storage do not
/// start with another member in that file, so the list lies beside it.
const INVITED_BY_PLAN: &str = "invited-by-plan.json";
const LIMITS: &str = "limits.json";
const MAX_WAITING: usize = 10_000;
// A file takes whole blocks on disk, so many tiny files must not count as nearly nothing.
const BLOCK: u64 = 4096;
/// The folder of an account that holds its feedback, which does not count as used storage.
pub(super) const FEEDBACK: &str = "feedback";
/// Whether the account shares what it uses. This does not count as used storage either.
pub(super) const ACTIVITY: &str = "activity.json";

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Limits {
    /// The most that all accounts together may be given.
    total_bytes: u64,
    /// What each plan includes.
    account_bytes: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            total_bytes: 10 * 1024 * 1024 * 1024,
            account_bytes: 1024 * 1024 * 1024,
        }
    }
}

/// What an administrator chose instead of the `Limits` from the configuration.
#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PlanLimits {
    #[serde(rename = "freeBytes")]
    free: u64,
    #[serde(rename = "plusBytes")]
    plus: u64,
    /// The most that all accounts together may be given.
    #[serde(rename = "totalBytes")]
    total: u64,
}

impl From<Limits> for PlanLimits {
    fn from(limits: Limits) -> Self {
        Self {
            free: limits.account_bytes,
            plus: limits.account_bytes,
            total: limits.total_bytes,
        }
    }
}

impl PlanLimits {
    fn of(self, tier: Tier) -> u64 {
        match tier {
            Tier::Free => self.free,
            Tier::Plus => self.plus,
        }
    }

    fn fit(self) -> bool {
        self.free.max(self.plus) <= self.total
    }
}

/// Whether a new account needs the approval of an administrator.
#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum SignUp {
    #[default]
    Approval,
    Open,
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub(super) enum Standing {
    Waiting,
    Active {
        storage_bytes: u64,
        /// Whether the limit is the one of the plan and changes with it. Records from before plans
        /// had limits do not have this member, so their limit stays as it is.
        #[serde(default, skip_serializing_if = "is_false")]
        by_plan: bool,
    },
    Blocked {
        storage_bytes: u64,
        #[serde(default, skip_serializing_if = "is_false")]
        by_plan: bool,
    },
}

#[expect(
    clippy::trivially_copy_pass_by_ref,
    reason = "serde passes a reference"
)]
pub(super) fn is_false(value: &bool) -> bool {
    !value
}

impl Standing {
    fn storage_bytes(self) -> u64 {
        match self {
            Self::Waiting => 0,
            Self::Active { storage_bytes, .. } | Self::Blocked { storage_bytes, .. } => {
                storage_bytes
            }
        }
    }

    /// The same standing under these limits of the plans.
    fn under(mut self, limits: PlanLimits, tier: Tier) -> Self {
        if let Self::Active {
            storage_bytes,
            by_plan: true,
        }
        | Self::Blocked {
            storage_bytes,
            by_plan: true,
        } = &mut self
        {
            *storage_bytes = limits.of(tier);
        }
        self
    }
}

/// What an administrator decides about an account. Without a limit of its own it follows its plan.
#[derive(Clone, Copy, Deserialize)]
#[serde(
    tag = "state",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub(super) enum Decision {
    Waiting,
    Active { storage_bytes: Option<u64> },
    Blocked { storage_bytes: Option<u64> },
}

/// Players see their plan. It decides how much an account can store.
#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Tier {
    #[default]
    Free,
    Plus,
}

/// How a person proved who they are.
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum SignUpMethod {
    Google,
    Email,
}

/// The first sign-in of an account.
#[derive(Clone, Copy, Deserialize, Serialize)]
pub(super) struct SignedUp {
    /// Seconds since 1970.
    pub(super) time: u64,
    pub(super) method: SignUpMethod,
}

#[derive(Clone, Deserialize, Serialize)]
struct Record {
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(default)]
    tier: Tier,
    /// Only administrators see this. Accounts with an access code never signed up, and accounts
    /// from before this member do not have it.
    #[serde(rename = "signedUp", skip_serializing_if = "Option::is_none")]
    signed_up: Option<SignedUp>,
    #[serde(flatten)]
    standing: Standing,
}

/// Whoever signs up with this address gets an active account at once. The address is in small
/// letters.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Invited {
    email: String,
    storage_bytes: u64,
    #[serde(skip)]
    by_plan: bool,
}

impl Invited {
    /// Every account starts with the plan Free.
    fn follow(&mut self, limits: PlanLimits) {
        if self.by_plan {
            self.storage_bytes = limits.of(Tier::Free);
        }
    }
}

struct Account {
    record: Record,
    used_bytes: u64,
}

/// Whose data something is. Only the account holds the name and address, so no copy gets old.
#[derive(Clone, Serialize)]
pub(super) struct Person {
    pub(super) id: String,
    pub(super) name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) email: Option<String>,
}

impl From<&Account> for Person {
    fn from(Account { record, .. }: &Account) -> Self {
        Self {
            id: record.id.clone(),
            name: record.name.clone(),
            email: record.email.clone(),
        }
    }
}

/// What an administrator may know about every account.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Overview {
    #[serde(flatten)]
    record: Record,
    used_bytes: u64,
    administrator: bool,
}

impl Overview {
    pub(super) fn standing(&self) -> Standing {
        self.record.standing
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Register {
    total_bytes: u64,
    assigned_bytes: u64,
    free_bytes: u64,
    plus_bytes: u64,
    accounts: Vec<Overview>,
    invited: Vec<Invited>,
}

pub(super) enum Refusal {
    Unknown,
    /// Only the configuration decides about administrators.
    Administrator,
    /// The address has an account already or is invited already.
    Taken,
    /// An account that was decided on cannot wait again.
    Decided,
    /// The limits of all accounts would exceed the total.
    Total,
    Failed,
}

#[derive(Clone)]
pub(super) struct Storage(Arc<Shared>);

struct Shared {
    root: PathBuf,
    /// Changes only while the accounts are locked, like `invited`.
    limits: Mutex<PlanLimits>,
    sign_up: SignUp,
    administrators: HashSet<String>,
    log: Log,
    /// Held from the check of the limits until a change is stored, so that accounts and invitations
    /// together never exceed the total. Whoever changes neither never waits for the disk.
    writing: Mutex<()>,
    accounts: Mutex<BTreeMap<String, Account>>,
    invited: Mutex<Vec<Invited>>,
}

impl Storage {
    pub(super) fn open(
        root: PathBuf,
        limits: Limits,
        sign_up: SignUp,
        administrators: HashSet<String>,
    ) -> Result<Self, String> {
        let limits = PlanLimits::from(limits);
        if !limits.fit() {
            return Err("One account cannot store more than all accounts together.".into());
        }
        let storage = Self(Arc::new(Shared {
            log: Log::open(root.join("log")),
            root,
            limits: Mutex::new(limits),
            sign_up,
            administrators,
            writing: Mutex::default(),
            accounts: Mutex::default(),
            invited: Mutex::default(),
        }));
        storage
            .read_records()
            .map_err(|error| format!("Cannot read the accounts: {error}"))?;
        Ok(storage)
    }

    fn read_records(&self) -> io::Result<()> {
        let folders = match fs::read_dir(&self.0.root) {
            Ok(folders) => folders,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        *self.invited() = match fs::read(self.shared_file(INVITED)) {
            Ok(invited) => serde_json::from_slice(&invited)?,
            Err(error) if error.kind() == ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error),
        };
        match fs::read(self.shared_file(LIMITS)) {
            Ok(limits) => {
                let limits: PlanLimits = serde_json::from_slice(&limits)?;
                if !limits.fit() {
                    return Err(io::Error::other(
                        "A plan has more storage than all accounts.",
                    ));
                }
                *self.limits_mut() = limits;
            }
            Err(error) if error.kind() == ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        let limits = self.limits();
        let by_plan = self.stored_by_plan()?;
        for invited in &mut *self.invited() {
            invited.by_plan = by_plan.iter().any(|known| known.email == invited.email);
            invited.follow(limits);
        }
        let mut accounts = self.accounts();
        for folder in folders {
            let folder = folder?;
            // The analyses of an account can be older than its record.
            if !folder.file_type()?.is_dir() || !folder.path().join(RECORD).try_exists()? {
                continue;
            }
            let folder = folder.path();
            let mut record: Record = serde_json::from_slice(&fs::read(folder.join(RECORD))?)?;
            if self.folder(&record.id) != folder {
                return Err(io::Error::other("A record lies in the wrong folder."));
            }
            record.standing = record.standing.under(limits, record.tier);
            let used_bytes = used(&folder)?;
            accounts.insert(record.id.clone(), Account { record, used_bytes });
        }
        // The server can stop between the two writes of a first sign-in.
        self.invited()
            .retain(|invited| !has_address(&accounts, &invited.email));
        Ok(())
    }

    fn writing(&self) -> MutexGuard<'_, ()> {
        self.0
            .writing
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn accounts(&self) -> MutexGuard<'_, BTreeMap<String, Account>> {
        // Every change is one assignment, so a panic elsewhere leaves nothing half done.
        self.0
            .accounts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn invited(&self) -> MutexGuard<'_, Vec<Invited>> {
        self.0
            .invited
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn limits_mut(&self) -> MutexGuard<'_, PlanLimits> {
        self.0.limits.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn limits(&self) -> PlanLimits {
        *self.limits_mut()
    }

    pub(super) fn folder(&self, id: &str) -> PathBuf {
        self.0.root.join(hex::encode(Sha256::digest(id.as_bytes())))
    }

    /// A file for the whole server, which is backed up together with the accounts.
    pub(super) fn shared_file(&self, name: &str) -> PathBuf {
        self.0.root.join(name)
    }

    pub(super) fn log(&self) -> &Log {
        &self.0.log
    }

    pub(super) fn is_administrator(&self, id: &str) -> bool {
        self.0.administrators.contains(id)
    }

    /// Registers an account from the configuration. Its record is written once it changes.
    pub(super) fn grant(&self, id: &str, name: &str) -> io::Result<()> {
        let used_bytes = used(&self.folder(id))?;
        let mut accounts = self.accounts();
        let free = self.free(&accounts);
        let tier = tier(&accounts, id);
        let standing = match self.known(&accounts, id) {
            Standing::Waiting => self.first_limit(tier, free),
            decided @ (Standing::Active { .. } | Standing::Blocked { .. }) => decided,
        };
        let record = Record {
            id: id.to_owned(),
            name: name.to_owned(),
            email: None,
            tier,
            signed_up: None,
            standing,
        };
        accounts.insert(id.to_owned(), Account { record, used_bytes });
        Ok(())
    }

    /// Registers whoever a sign-in service has identified, or updates their name and address.
    pub(super) fn sign_in(
        &self,
        id: &str,
        name: &str,
        email: &str,
        now: SignedUp,
    ) -> io::Result<()> {
        let counted = used(&self.folder(id))?;
        let _writing = self.writing();
        let accounts = self.accounts();
        let free = self.free(&accounts);
        let email_key = email.to_ascii_lowercase();
        let invited = self
            .invited()
            .iter()
            .find(|invited| invited.email == email_key)
            .cloned();
        let tier = tier(&accounts, id);
        let standing = match (self.known(&accounts, id), &invited) {
            (
                Standing::Waiting,
                &Some(Invited {
                    storage_bytes,
                    by_plan: false,
                    ..
                }),
            ) => Standing::Active {
                storage_bytes,
                by_plan: false,
            },
            (Standing::Waiting, &Some(Invited { storage_bytes, .. })) => {
                self.first_limit(tier, free.saturating_add(storage_bytes))
            }
            (Standing::Waiting, None)
                if self.is_administrator(id)
                    || matches!(self.0.sign_up, SignUp::Open) && free >= self.limits().of(tier) =>
            {
                self.first_limit(tier, free)
            }
            (
                known @ (Standing::Waiting | Standing::Active { .. } | Standing::Blocked { .. }),
                _,
            ) => known,
        };
        let waiting = accounts
            .values()
            .filter(|account| matches!(account.record.standing, Standing::Waiting))
            .count();
        if matches!(standing, Standing::Waiting)
            && !accounts.contains_key(id)
            && waiting >= MAX_WAITING
        {
            return Err(io::Error::other("Too many accounts wait for approval."));
        }
        let record = Record {
            id: id.to_owned(),
            name: name.to_owned(),
            email: Some(email.to_owned()),
            tier,
            signed_up: accounts
                .get(id)
                .map_or(Some(now), |account| account.record.signed_up),
            standing,
        };
        let event = if accounts.contains_key(id) {
            Event::SignedIn
        } else {
            Event::SignedUp
        };
        drop(accounts);
        self.log().add(id, event)?;
        self.write(&record)?;
        let mut accounts = self.accounts();
        // Another session of a known account can save meanwhile, so its own count stays.
        let used_bytes = accounts
            .get(id)
            .map_or(counted, |account| account.used_bytes);
        accounts.insert(id.to_owned(), Account { record, used_bytes });
        drop(accounts);
        if invited.is_some() {
            // Should this fail, nobody is signed in, and the next attempt does the same again.
            self.keep_invited(|invited| invited.email != email_key)?;
        }
        Ok(())
    }

    /// The recorded standing. An administrator from the configuration is never blocked.
    fn known(&self, accounts: &BTreeMap<String, Account>, id: &str) -> Standing {
        match accounts.get(id).map(|account| account.record.standing) {
            None => Standing::Waiting,
            Some(Standing::Blocked {
                storage_bytes,
                by_plan,
            }) if self.is_administrator(id) => Standing::Active {
                storage_bytes,
                by_plan,
            },
            Some(standing) => standing,
        }
    }

    fn free(&self, accounts: &BTreeMap<String, Account>) -> u64 {
        self.limits().total.saturating_sub(self.given(accounts))
    }

    /// The limits of all accounts and of everybody who is invited.
    fn given(&self, accounts: &BTreeMap<String, Account>) -> u64 {
        self.invited()
            .iter()
            .fold(assigned(accounts), |sum, invited| {
                sum.saturating_add(invited.storage_bytes)
            })
    }

    /// The limit of the plan, or less where not enough is left.
    fn first_limit(&self, tier: Tier, free: u64) -> Standing {
        let limit = self.limits().of(tier);
        Standing::Active {
            storage_bytes: limit.min(free),
            by_plan: limit <= free,
        }
    }

    fn write(&self, record: &Record) -> io::Result<()> {
        let folder = self.folder(&record.id);
        fs::create_dir_all(&folder)?;
        let mut staged = NamedTempFile::new_in(&folder)?;
        serde_json::to_writer(&mut staged, record)?;
        staged.as_file().sync_all()?;
        staged.persist(folder.join(RECORD))?;
        Ok(())
    }

    fn overview(&self, account: &Account) -> Overview {
        Overview {
            record: account.record.clone(),
            used_bytes: account.used_bytes,
            administrator: self.is_administrator(&account.record.id),
        }
    }

    /// Whether the account may use collections and analyses.
    pub(super) fn is_active(&self, id: &str) -> bool {
        self.accounts()
            .get(id)
            .is_some_and(|account| matches!(account.record.standing, Standing::Active { .. }))
    }

    /// What an account sees of itself.
    pub(super) fn account(&self, id: &str) -> Option<Overview> {
        let mut own = self
            .accounts()
            .get(id)
            .map(|account| self.overview(account))?;
        own.record.signed_up = None;
        if let Standing::Active { by_plan, .. } | Standing::Blocked { by_plan, .. } =
            &mut own.record.standing
        {
            *by_plan = false;
        }
        Some(own)
    }

    pub(super) fn person(&self, id: &str) -> Option<Person> {
        self.accounts().get(id).map(Person::from)
    }

    pub(super) fn people(&self) -> Vec<Person> {
        self.accounts().values().map(Person::from).collect()
    }

    /// The IDs of the blocked accounts.
    pub(super) fn blocked(&self) -> Vec<String> {
        self.accounts()
            .values()
            .filter(|account| matches!(account.record.standing, Standing::Blocked { .. }))
            .map(|account| account.record.id.clone())
            .collect()
    }

    pub(super) fn register(&self) -> Register {
        let accounts = self.accounts();
        let limits = self.limits();
        Register {
            total_bytes: limits.total,
            assigned_bytes: self.given(&accounts),
            free_bytes: limits.free,
            plus_bytes: limits.plus,
            accounts: accounts
                .values()
                .map(|account| self.overview(account))
                .collect(),
            invited: self.invited().clone(),
        }
    }

    /// Changes what the plans include. The accounts that follow their plan change with it.
    pub(super) fn set_limits(&self, by: &str, limits: PlanLimits) -> Result<(), Refusal> {
        let _writing = self.writing();
        if limits == self.limits() {
            return Ok(());
        }
        let mut invited = self.invited().clone();
        for invited in &mut invited {
            invited.follow(limits);
        }
        let records: Vec<_> = self
            .accounts()
            .values()
            .map(|account| account.record.clone())
            .collect();
        let given = records
            .iter()
            .map(|record| record.standing.under(limits, record.tier))
            .map(Standing::storage_bytes)
            .chain(invited.iter().map(|invited| invited.storage_bytes))
            .fold(0, u64::saturating_add);
        // Lowering is always possible, even while more is given than the total.
        if !limits.fit() || given > limits.total && given > self.given(&self.accounts()) {
            return Err(Refusal::Total);
        }
        let event = Event::LimitsChanged(limits);
        self.log().add(by, event).map_err(|_| Refusal::Failed)?;
        // An account from the configuration without a record only gets what is left at the next start.
        // With one, it keeps what it has although more is given than the total.
        for record in &records {
            if given > limits.total && !self.folder(&record.id).join(RECORD).exists() {
                self.write(record).map_err(|_| Refusal::Failed)?;
            }
        }
        self.write_shared(LIMITS, &limits)
            .map_err(|_| Refusal::Failed)?;
        let mut accounts = self.accounts();
        *self.limits_mut() = limits;
        *self.invited() = invited;
        for Account { record, .. } in accounts.values_mut() {
            record.standing = record.standing.under(limits, record.tier);
        }
        Ok(())
    }

    /// Without a limit of its own the account follows its plan.
    pub(super) fn invite(
        &self,
        by: &str,
        email: &str,
        storage_bytes: Option<u64>,
    ) -> Result<(), Refusal> {
        let _writing = self.writing();
        let mut invited = Invited {
            email: email.to_ascii_lowercase(),
            storage_bytes: storage_bytes.unwrap_or_default(),
            by_plan: storage_bytes.is_none(),
        };
        invited.follow(self.limits());
        let mut all = self.invited().clone();
        if has_address(&self.accounts(), &invited.email)
            || all.iter().any(|known| known.email == invited.email)
        {
            return Err(Refusal::Taken);
        }
        if invited.storage_bytes > self.free(&self.accounts()) {
            return Err(Refusal::Total);
        }
        let event = Event::Invited {
            email: invited.email.clone(),
            storage_bytes: invited.storage_bytes,
        };
        self.log().add(by, event).map_err(|_| Refusal::Failed)?;
        all.push(invited);
        self.write_invited(all).map_err(|_| Refusal::Failed)
    }

    pub(super) fn uninvite(&self, by: &str, email: &str) -> Result<(), Refusal> {
        let _writing = self.writing();
        if !self.invited().iter().any(|invited| invited.email == email) {
            return Err(Refusal::Unknown);
        }
        let event = Event::Uninvited {
            email: email.to_owned(),
        };
        self.log().add(by, event).map_err(|_| Refusal::Failed)?;
        self.keep_invited(|invited| invited.email != email)
            .map_err(|_| Refusal::Failed)
    }

    fn keep_invited(&self, keep: impl FnMut(&Invited) -> bool) -> io::Result<()> {
        let mut all = self.invited().clone();
        all.retain(keep);
        self.write_invited(all)
    }

    fn write_invited(&self, all: Vec<Invited>) -> io::Result<()> {
        // New limits do not write the invitations, so the file can hold those that follow the plan
        // with an older limit. The server can stop between the two writes, so the list names both.
        let mut by_plan = self.stored_by_plan()?;
        by_plan.extend(all.iter().filter(|invited| invited.by_plan).cloned());
        // An invitation in this list alone means nothing, so it goes first.
        self.write_shared(INVITED_BY_PLAN, &by_plan)?;
        self.write_shared(INVITED, &all)?;
        *self.invited() = all;
        Ok(())
    }

    /// The invitations in both files. Only these follow the plan after a restart, because an older
    /// server can have replaced one with an invitation that has its own limit.
    fn stored_by_plan(&self) -> io::Result<Vec<Invited>> {
        let read = |name| match fs::read(self.shared_file(name)) {
            Ok(invited) => Ok(serde_json::from_slice(&invited)?),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error),
        };
        let stored: Vec<Invited> = read(INVITED)?;
        let mut by_plan: Vec<Invited> = read(INVITED_BY_PLAN)?;
        by_plan.retain(|known| {
            stored.iter().any(|invited| {
                known.email == invited.email && known.storage_bytes == invited.storage_bytes
            })
        });
        Ok(by_plan)
    }

    fn write_shared(&self, name: &str, content: &impl Serialize) -> io::Result<()> {
        fs::create_dir_all(&self.0.root)?;
        let mut staged = NamedTempFile::new_in(&self.0.root)?;
        serde_json::to_writer(&mut staged, content)?;
        staged.as_file().sync_all()?;
        staged.persist(self.shared_file(name))?;
        Ok(())
    }

    pub(super) fn decide(&self, by: &str, id: &str, decided: Decision) -> Result<(), Refusal> {
        let _writing = self.writing();
        let known = self.record(id)?;
        let of_plan = self.limits().of(known.tier);
        let standing = match decided {
            Decision::Waiting => return Err(Refusal::Decided),
            Decision::Blocked { .. } if self.is_administrator(id) => {
                return Err(Refusal::Administrator);
            }
            Decision::Active { storage_bytes } => Standing::Active {
                storage_bytes: storage_bytes.unwrap_or(of_plan),
                by_plan: storage_bytes.is_none(),
            },
            Decision::Blocked { storage_bytes } => Standing::Blocked {
                storage_bytes: storage_bytes.unwrap_or(of_plan),
                by_plan: storage_bytes.is_none(),
            },
        };
        if more(known.standing, standing) > self.free(&self.accounts()) {
            return Err(Refusal::Total);
        }
        if let Some(event) = decision(&known, standing) {
            self.log().add(by, event).map_err(|_| Refusal::Failed)?;
        }
        self.replace(Record { standing, ..known })
    }

    pub(super) fn set_tier(&self, by: &str, id: &str, tier: Tier) -> Result<(), Refusal> {
        let _writing = self.writing();
        let known = self.record(id)?;
        if known.tier == tier {
            return Ok(());
        }
        let standing = known.standing.under(self.limits(), tier);
        if more(known.standing, standing) > self.free(&self.accounts()) {
            return Err(Refusal::Total);
        }
        let event = Event::TierChanged {
            account: id.to_owned(),
            tier,
        };
        self.log().add(by, event).map_err(|_| Refusal::Failed)?;
        self.replace(Record {
            tier,
            standing,
            ..known
        })
    }

    fn record(&self, id: &str) -> Result<Record, Refusal> {
        self.accounts()
            .get(id)
            .map(|account| account.record.clone())
            .ok_or(Refusal::Unknown)
    }

    /// Saves go on meanwhile, so the count of the account stays.
    fn replace(&self, record: Record) -> Result<(), Refusal> {
        self.write(&record).map_err(|_| Refusal::Failed)?;
        if let Some(account) = self.accounts().get_mut(&record.id) {
            account.record = record;
        }
        Ok(())
    }

    /// Takes the space for a new file, so that two saves never share the last free space.
    pub(super) fn reserve(&self, id: &str, length: u64) -> Option<Reservation> {
        self.reserve_growth(id, 0, length)
    }

    /// Takes the space that a file needs to grow from one length to another.
    pub(super) fn reserve_growth(&self, id: &str, from: u64, to: u64) -> Option<Reservation> {
        let bytes = blocks(to).saturating_sub(blocks(from));
        let mut accounts = self.accounts();
        let account = accounts.get_mut(id)?;
        let used_bytes = account.used_bytes.saturating_add(bytes);
        if used_bytes > account.record.standing.storage_bytes() {
            return None;
        }
        account.used_bytes = used_bytes;
        Some(Reservation {
            storage: self.clone(),
            id: id.to_owned(),
            bytes,
        })
    }

    /// Counts a file that has another length now. No limit stops this, because a full account must
    /// be able to delete.
    pub(super) fn count(&self, id: &str, from: u64, to: u64) {
        if let Some(account) = self.accounts().get_mut(id) {
            account.used_bytes = account
                .used_bytes
                .saturating_sub(blocks(from))
                .saturating_add(blocks(to));
        }
    }
}

/// Space for a file that is not stored yet. It is free again unless the file is kept.
pub(super) struct Reservation {
    storage: Storage,
    id: String,
    bytes: u64,
}

impl Reservation {
    pub(super) fn keep(mut self) {
        self.bytes = 0;
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Some(account) = self.storage.accounts().get_mut(&self.id) {
            account.used_bytes = account.used_bytes.saturating_sub(self.bytes);
        }
    }
}

fn tier(accounts: &BTreeMap<String, Account>, id: &str) -> Tier {
    accounts
        .get(id)
        .map_or(Tier::default(), |account| account.record.tier)
}

/// What an account gets on top. Lowering a limit is always possible, even after the total itself
/// was lowered.
fn more(before: Standing, after: Standing) -> u64 {
    after.storage_bytes().saturating_sub(before.storage_bytes())
}

/// What the log says about this decision, or nothing when it changes nothing.
fn decision(Record { id, standing, .. }: &Record, decided: Standing) -> Option<Event> {
    let account = id.clone();
    match (standing, decided) {
        (same, _) if *same == decided => None,
        (
            Standing::Active { .. },
            Standing::Active {
                storage_bytes,
                by_plan,
            },
        )
        | (
            Standing::Blocked { .. },
            Standing::Blocked {
                storage_bytes,
                by_plan,
            },
        ) => Some(Event::StorageChanged {
            account,
            storage_bytes,
            by_plan,
        }),
        (_, Standing::Active { storage_bytes, .. }) => Some(Event::Activated {
            account,
            storage_bytes,
        }),
        (_, Standing::Blocked { .. }) => Some(Event::Blocked { account }),
        (_, Standing::Waiting) => None,
    }
}

/// `address` is in lower case.
fn has_address(accounts: &BTreeMap<String, Account>, address: &str) -> bool {
    accounts
        .values()
        .filter_map(|account| account.record.email.as_ref())
        .any(|email| email.to_ascii_lowercase() == address)
}

fn assigned(accounts: &BTreeMap<String, Account>) -> u64 {
    accounts.values().fold(0, |sum, account| {
        sum.saturating_add(account.record.standing.storage_bytes())
    })
}

fn blocks(length: u64) -> u64 {
    length.div_ceil(BLOCK).saturating_mul(BLOCK)
}

/// Everything in the folder of an account that it saved itself.
fn used(folder: &Path) -> io::Result<u64> {
    let entries = match fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    let mut bytes = 0_u64;
    for entry in entries {
        let entry = entry?;
        let file = entry.metadata()?;
        bytes = bytes.saturating_add(if file.is_dir() && entry.file_name() != FEEDBACK {
            used(&entry.path())?
        } else if file.is_dir() || entry.file_name() == RECORD || entry.file_name() == ACTIVITY {
            0
        } else {
            blocks(file.len())
        });
    }
    Ok(bytes)
}
