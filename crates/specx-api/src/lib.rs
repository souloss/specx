//! specX HTTP boundary.
//!
//! The API owns transport concerns only. Domain invariants and durable writes
//! remain in `specx-core`; the specX Web host derives the request context from its
//! server-side session before this router is invoked.

mod backup_storage;
pub mod errors;
mod request_agent;
mod resources;

use errors::{ErrorKind, ErrorResponse};
pub use resources::{ApiDoc, CatalogResponse, SpecificationResponse, router};
use resources::{backup_file_name, backup_prefix};

use axum::middleware::{self, Next};
use axum::{
    Json, Router,
    extract::{Path, Query, Request, State},
    http::{
        HeaderMap, HeaderValue, StatusCode,
        header::{CONTENT_TYPE, ETAG, HOST, IF_MATCH, ORIGIN},
    },
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
};
use backup_storage::{BackupObject, BackupStorage};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use specx_controller::{FileContentStore, GitFailureClass, GitProviderError};
use specx_core::persistence::{
    AuditEvent, BackupArtifact, ControllerTask, DbmlBindingTransition, DbmlSyncAttempt, DbmlSyncRecord,
    IdempotencyRecord, IntegrationRecord, LATEST_SCHEMA_VERSION, OpenApiEnvironmentRecord,
    OpenApiProviderSettingsRecord, OpenApiPublication, PersistenceError, RepositorySnapshotFile,
    RepositorySyncSchedule, SecretRecord, SpecificationRevision, SqliteStore, WebSession, WorkspaceInvitation,
    WorkspaceMember, WorkspaceMembership,
};
#[cfg(feature = "postgres")]
use specx_core::postgres::PostgresStore;
use specx_core::{
    CodeBindingRole, CodeEntityKind, CodeExecutionScope, CodeRevisionKind, CodeSource, CodeSourceType, Core, CoreError,
    Id, Repository, RepositorySnapshot, Service, ServiceCodeBinding, ServiceGroup, ServiceGroupOrder, Specification,
    SpecificationCodeBinding, SpecificationKind, SpecificationRefKind, Tag, Workspace, WorkspaceContext,
    normalize_repository_url,
};
use std::path::{Path as FsPath, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use tokio::sync::Mutex;
use utoipa::OpenApi;

static REQUEST_ID_SEQUENCE: AtomicU64 = AtomicU64::new(1);

fn test_backup_root() -> PathBuf {
    let stamp =
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |duration| duration.as_nanos());
    std::env::temp_dir().join(format!("specx-api-backups-{}-{stamp}", std::process::id()))
}

fn test_content_root() -> PathBuf {
    let stamp =
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |duration| duration.as_nanos());
    std::env::temp_dir().join(format!("specx-api-content-{}-{stamp}", std::process::id()))
}

#[derive(Clone)]
pub struct ApiState {
    inner: Arc<Mutex<ApiInner>>,
    content_store: Arc<FileContentStore>,
    backup_root: Arc<PathBuf>,
    backup_storage: Option<Arc<BackupStorage>>,
    backup_retention: usize,
    metrics: Arc<ApiMetrics>,
    postgres_backend: bool,
    repository_validation: bool,
    public_origin: Option<PublicOrigin>,
    webhook_secret: Option<Arc<String>>,
    request_agent: Arc<request_agent::AgentRuntime>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct PublicOrigin {
    scheme: String,
    authority: String,
}

#[derive(Default)]
struct ApiMetrics {
    requests_total: AtomicU64,
    backups_created_total: AtomicU64,
    backup_creation_failures_total: AtomicU64,
    backups_restored_total: AtomicU64,
    backup_restore_failures_total: AtomicU64,
    invitations_expired_total: AtomicU64,
    invitation_cleanup_failures_total: AtomicU64,
    ready: AtomicU64,
}

impl ApiMetrics {
    fn storage_ready() -> Self {
        Self { ready: AtomicU64::new(1), ..Self::default() }
    }
}

struct ApiInner {
    store: StoreBackend,
    seed_core: Option<Core>,
}

enum StoreBackend {
    Sqlite(SqliteStore),
    #[cfg(feature = "postgres")]
    Postgres(PostgresStore),
}

impl StoreBackend {
    fn sqlite(store: SqliteStore) -> Self {
        Self::Sqlite(store)
    }

    #[cfg(feature = "postgres")]
    fn postgres(store: PostgresStore) -> Self {
        Self::Postgres(store)
    }

    fn ready(&self) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.ready(),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => run_postgres_future(store.clone(), |store| async move { store.ready().await }),
        }
    }

    fn schema_version(&self) -> i64 {
        match self {
            Self::Sqlite(_) => LATEST_SCHEMA_VERSION,
            #[cfg(feature = "postgres")]
            Self::Postgres(_) => LATEST_SCHEMA_VERSION,
        }
    }

    fn authorize_workspace(&self, context: &WorkspaceContext) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.authorize_workspace(context),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                run_postgres_future(
                    store.clone(),
                    move |store| async move { store.authorize_workspace(&context).await },
                )
            }
        }
    }

    fn workspace_member_role(
        &self,
        context: &WorkspaceContext,
        actor_id: &str,
    ) -> Result<Option<String>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.workspace_member_role(context, actor_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let actor_id = actor_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.workspace_member_role(&context, &actor_id).await
                })
            }
        }
    }

    fn consume_rate_limit(
        &self,
        context: &WorkspaceContext,
        now: i64,
        window_seconds: i64,
        limit: u32,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.consume_rate_limit(context, now, window_seconds, limit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.consume_rate_limit(&context, now, window_seconds, limit).await
                })
            }
        }
    }

    fn load_core(&self, context: &WorkspaceContext) -> Result<Core, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.load_core(context),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                run_postgres_future(store.clone(), move |store| async move { store.load_core(&context).await })
            }
        }
    }

    fn persist_core_with_audit(
        &self,
        core: &Core,
        context: &WorkspaceContext,
        audit: Option<&AuditEvent>,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.persist_core_with_audit(core, context, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let core = core.clone();
                let context = context.clone();
                let audit = audit.cloned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.persist_core_with_audit(&core, &context, audit.as_ref()).await
                })
            }
        }
    }

    fn persist_core_with_audit_and_idempotency(
        &self,
        core: &Core,
        context: &WorkspaceContext,
        audit: Option<&AuditEvent>,
        idempotency: Option<(&str, &str, &str, &str, &str, &str)>,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.persist_core_with_audit_and_idempotency(core, context, audit, idempotency),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let core = core.clone();
                let context = context.clone();
                let audit = audit.cloned();
                let idempotency =
                    idempotency.map(|(key, tenant, workspace, fingerprint, resource_type, resource_id)| {
                        (
                            key.to_owned(),
                            tenant.to_owned(),
                            workspace.to_owned(),
                            fingerprint.to_owned(),
                            resource_type.to_owned(),
                            resource_id.to_owned(),
                        )
                    });
                run_postgres_future(store.clone(), move |store| async move {
                    let idempotency = idempotency.as_ref().map(|values| {
                        (
                            values.0.as_str(),
                            values.1.as_str(),
                            values.2.as_str(),
                            values.3.as_str(),
                            values.4.as_str(),
                            values.5.as_str(),
                        )
                    });
                    store.persist_core_with_audit_and_idempotency(&core, &context, audit.as_ref(), idempotency).await
                })
            }
        }
    }

    fn load_idempotency(&self, key: &str) -> Result<Option<IdempotencyRecord>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.load_idempotency(key),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let key = key.to_owned();
                run_postgres_future(store.clone(), move |store| async move { store.load_idempotency(&key).await })
            }
        }
    }

    fn upsert_repository_snapshot(
        &self,
        context: &WorkspaceContext,
        snapshot: &RepositorySnapshot,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.upsert_repository_snapshot(context, snapshot),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let snapshot = snapshot.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.upsert_repository_snapshot(&context, &snapshot).await
                })
            }
        }
    }

    fn upsert_repository_snapshot_file(&self, file: &RepositorySnapshotFile) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.upsert_repository_snapshot_file(file),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let file = file.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.upsert_repository_snapshot_file(&file).await
                })
            }
        }
    }

    fn repository_snapshot_files(&self, snapshot_id: &str) -> Result<Vec<RepositorySnapshotFile>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.repository_snapshot_files(snapshot_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let snapshot_id = snapshot_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.repository_snapshot_files(&snapshot_id).await
                })
            }
        }
    }

    fn enqueue_controller_task(&self, task: &ControllerTask) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.enqueue_controller_task(task),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let task = task.clone();
                run_postgres_future(
                    store.clone(),
                    move |store| async move { store.enqueue_controller_task(&task).await },
                )
            }
        }
    }

    fn claim_due_controller_tasks(
        &self,
        now: &str,
        lease_until: &str,
        limit: usize,
    ) -> Result<Vec<ControllerTask>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.claim_due_controller_tasks(now, lease_until, limit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let now = now.to_owned();
                let lease_until = lease_until.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.claim_due_controller_tasks(&now, &lease_until, limit).await
                })
            }
        }
    }

    fn controller_task(&self, task_id: &str) -> Result<Option<ControllerTask>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.controller_task(task_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let task_id = task_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move { store.controller_task(&task_id).await })
            }
        }
    }

    fn complete_controller_task(&self, task_id: &str, now: &str) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.complete_controller_task(task_id, now),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let task_id = task_id.to_owned();
                let now = now.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.complete_controller_task(&task_id, &now).await
                })
            }
        }
    }

    fn fail_controller_task(
        &self,
        task_id: &str,
        retry: bool,
        error: &str,
        next_run_at: &str,
        now: &str,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.fail_controller_task(task_id, retry, error, next_run_at, now),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let task_id = task_id.to_owned();
                let error = error.to_owned();
                let next_run_at = next_run_at.to_owned();
                let now = now.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.fail_controller_task(&task_id, retry, &error, &next_run_at, &now).await
                })
            }
        }
    }

    fn upsert_repository_sync_schedule(&self, schedule: &RepositorySyncSchedule) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.upsert_repository_sync_schedule(schedule),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let schedule = schedule.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.upsert_repository_sync_schedule(&schedule).await
                })
            }
        }
    }

    fn due_repository_sync_schedules(
        &self,
        now: &str,
        limit: usize,
    ) -> Result<Vec<RepositorySyncSchedule>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.due_repository_sync_schedules(now, limit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let now = now.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.due_repository_sync_schedules(&now, limit).await
                })
            }
        }
    }

    fn advance_repository_sync_schedule(
        &self,
        id: &str,
        next_run_at: &str,
        now: &str,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.advance_repository_sync_schedule(id, next_run_at, now),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let id = id.to_owned();
                let next_run_at = next_run_at.to_owned();
                let now = now.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.advance_repository_sync_schedule(&id, &next_run_at, &now).await
                })
            }
        }
    }

    fn upsert_secret(&self, secret: &SecretRecord) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.upsert_secret(secret),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let secret = secret.clone();
                run_postgres_future(store.clone(), move |store| async move { store.upsert_secret(&secret).await })
            }
        }
    }

    fn secret_by_id(
        &self,
        tenant_id: &str,
        workspace_id: &str,
        id: &str,
    ) -> Result<Option<SecretRecord>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.secret_by_id(tenant_id, workspace_id, id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let tenant_id = tenant_id.to_owned();
                let workspace_id = workspace_id.to_owned();
                let id = id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.secret_by_id(&tenant_id, &workspace_id, &id).await
                })
            }
        }
    }

    fn list_secrets(&self, tenant_id: &str, workspace_id: &str) -> Result<Vec<SecretRecord>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.list_secrets(tenant_id, workspace_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let tenant_id = tenant_id.to_owned();
                let workspace_id = workspace_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.list_secrets(&tenant_id, &workspace_id).await
                })
            }
        }
    }

    fn delete_secret(&self, tenant_id: &str, workspace_id: &str, id: &str) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_secret(tenant_id, workspace_id, id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let tenant_id = tenant_id.to_owned();
                let workspace_id = workspace_id.to_owned();
                let id = id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_secret(&tenant_id, &workspace_id, &id).await
                })
            }
        }
    }

    fn upsert_integration(&self, integration: &IntegrationRecord) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.upsert_integration(integration),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let integration = integration.clone();
                run_postgres_future(
                    store.clone(),
                    move |store| async move { store.upsert_integration(&integration).await },
                )
            }
        }
    }

    fn list_integrations(
        &self,
        tenant_id: &str,
        workspace_id: &str,
    ) -> Result<Vec<IntegrationRecord>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.list_integrations(tenant_id, workspace_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let tenant_id = tenant_id.to_owned();
                let workspace_id = workspace_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.list_integrations(&tenant_id, &workspace_id).await
                })
            }
        }
    }

    fn upsert_openapi_provider_settings(
        &self,
        settings: &OpenApiProviderSettingsRecord,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.upsert_openapi_provider_settings(settings),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let settings = settings.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.upsert_openapi_provider_settings(&settings).await
                })
            }
        }
    }

    fn openapi_provider_settings(
        &self,
        tenant_id: &str,
        workspace_id: &str,
        service_id: &str,
    ) -> Result<Option<OpenApiProviderSettingsRecord>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.openapi_provider_settings(tenant_id, workspace_id, service_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let tenant_id = tenant_id.to_owned();
                let workspace_id = workspace_id.to_owned();
                let service_id = service_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.openapi_provider_settings(&tenant_id, &workspace_id, &service_id).await
                })
            }
        }
    }

    fn openapi_provider_settings_by_mock_public_id(
        &self,
        public_id: &str,
    ) -> Result<Option<OpenApiProviderSettingsRecord>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.openapi_provider_settings_by_mock_public_id(public_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let public_id = public_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.openapi_provider_settings_by_mock_public_id(&public_id).await
                })
            }
        }
    }

    fn upsert_openapi_environment(&self, environment: &OpenApiEnvironmentRecord) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.upsert_openapi_environment(environment),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let environment = environment.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.upsert_openapi_environment(&environment).await
                })
            }
        }
    }

    fn list_openapi_environments(
        &self,
        tenant_id: &str,
        workspace_id: &str,
        service_id: &str,
    ) -> Result<Vec<OpenApiEnvironmentRecord>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.list_openapi_environments(tenant_id, workspace_id, service_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let tenant_id = tenant_id.to_owned();
                let workspace_id = workspace_id.to_owned();
                let service_id = service_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.list_openapi_environments(&tenant_id, &workspace_id, &service_id).await
                })
            }
        }
    }

    fn openapi_environment_by_id(
        &self,
        tenant_id: &str,
        workspace_id: &str,
        service_id: &str,
        id: &str,
    ) -> Result<Option<OpenApiEnvironmentRecord>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.openapi_environment_by_id(tenant_id, workspace_id, service_id, id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let tenant_id = tenant_id.to_owned();
                let workspace_id = workspace_id.to_owned();
                let service_id = service_id.to_owned();
                let id = id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.openapi_environment_by_id(&tenant_id, &workspace_id, &service_id, &id).await
                })
            }
        }
    }

    fn openapi_environment_id_exists(&self, id: &str) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.openapi_environment_id_exists(id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let id = id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.openapi_environment_id_exists(&id).await
                })
            }
        }
    }

    fn delete_openapi_environment(
        &self,
        tenant_id: &str,
        workspace_id: &str,
        service_id: &str,
        id: &str,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_openapi_environment(tenant_id, workspace_id, service_id, id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let tenant_id = tenant_id.to_owned();
                let workspace_id = workspace_id.to_owned();
                let service_id = service_id.to_owned();
                let id = id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_openapi_environment(&tenant_id, &workspace_id, &service_id, &id).await
                })
            }
        }
    }

    fn workspace_members(&self, context: &WorkspaceContext) -> Result<Vec<WorkspaceMember>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.workspace_members(context),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                run_postgres_future(store.clone(), move |store| async move { store.workspace_members(&context).await })
            }
        }
    }

    fn create_workspace_invitation(
        &self,
        context: &WorkspaceContext,
        invitation: &WorkspaceInvitation,
        audit: &AuditEvent,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.create_workspace_invitation(context, invitation, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let store = store.clone();
                let context = context.clone();
                let invitation = invitation.clone();
                let audit = audit.clone();
                run_postgres_future(store, move |store| async move {
                    store.create_workspace_invitation(&context, &invitation, &audit).await
                })
            }
        }
    }

    fn workspace_invitations(&self, context: &WorkspaceContext) -> Result<Vec<WorkspaceInvitation>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.workspace_invitations(context),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                run_postgres_future(
                    store.clone(),
                    move |store| async move { store.workspace_invitations(&context).await },
                )
            }
        }
    }

    fn purge_expired_workspace_invitations(&self, now: &str) -> Result<u64, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.purge_expired_workspace_invitations(now),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let now = now.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.purge_expired_workspace_invitations(&now).await
                })
            }
        }
    }

    fn find_workspace_invitation(
        &self,
        tenant_id: &str,
        token_hash: &str,
    ) -> Result<Option<WorkspaceInvitation>, PersistenceError> {
        match self {
            Self::Sqlite(store) => {
                Ok(store.find_workspace_invitation(token_hash)?.filter(|invitation| invitation.tenant_id == tenant_id))
            }
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let tenant_id = tenant_id.to_owned();
                let token_hash = token_hash.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.find_workspace_invitation(&tenant_id, &token_hash).await
                })
            }
        }
    }

    fn accept_workspace_invitation(
        &self,
        context: &WorkspaceContext,
        token_hash: &str,
        now: &str,
        audit: &AuditEvent,
    ) -> Result<Option<WorkspaceMember>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.accept_workspace_invitation(context, token_hash, now, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let token_hash = token_hash.to_owned();
                let now = now.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.accept_workspace_invitation(&context, &token_hash, &now, &audit).await
                })
            }
        }
    }

    fn revoke_workspace_invitation(
        &self,
        context: &WorkspaceContext,
        invitation_id: &str,
        now: &str,
        audit: &AuditEvent,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.revoke_workspace_invitation(context, invitation_id, now, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let invitation_id = invitation_id.to_owned();
                let now = now.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.revoke_workspace_invitation(&context, &invitation_id, &now, &audit).await
                })
            }
        }
    }

    fn workspaces_for_actor(
        &self,
        tenant_id: &str,
        actor_id: &str,
    ) -> Result<Vec<WorkspaceMembership>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.workspaces_for_actor(tenant_id, actor_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let tenant_id = tenant_id.to_owned();
                let actor_id = actor_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.workspaces_for_actor(&tenant_id, &actor_id).await
                })
            }
        }
    }

    fn create_workspace(
        &self,
        context: &WorkspaceContext,
        workspace: &Workspace,
        audit: &AuditEvent,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.create_workspace(context, workspace, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let workspace = workspace.clone();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.create_workspace(&context, &workspace, &audit).await
                })
            }
        }
    }

    fn update_workspace(
        &self,
        context: &WorkspaceContext,
        workspace_id: &str,
        name: &str,
        audit: &AuditEvent,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.update_workspace(context, workspace_id, name, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let workspace_id = workspace_id.to_owned();
                let name = name.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.update_workspace(&context, &workspace_id, &name, &audit).await
                })
            }
        }
    }

    fn delete_workspace(
        &self,
        context: &WorkspaceContext,
        workspace_id: &str,
        audit: &AuditEvent,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_workspace(context, workspace_id, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let workspace_id = workspace_id.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_workspace(&context, &workspace_id, &audit).await
                })
            }
        }
    }

    fn delete_group(
        &self,
        context: &WorkspaceContext,
        group_id: &str,
        audit: &AuditEvent,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_group(context, group_id, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let group_id = group_id.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_group(&context, &group_id, &audit).await
                })
            }
        }
    }

    fn delete_tag(&self, context: &WorkspaceContext, tag_id: &str, audit: &AuditEvent) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_tag(context, tag_id, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let tag_id = tag_id.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_tag(&context, &tag_id, &audit).await
                })
            }
        }
    }

    fn delete_service(
        &self,
        context: &WorkspaceContext,
        service_id: &str,
        audit: &AuditEvent,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_service(context, service_id, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let service_id = service_id.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_service(&context, &service_id, &audit).await
                })
            }
        }
    }

    fn delete_code_source(
        &self,
        context: &WorkspaceContext,
        source_id: &str,
        audit: &AuditEvent,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_code_source(context, source_id, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let source_id = source_id.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_code_source(&context, &source_id, &audit).await
                })
            }
        }
    }

    fn delete_code_binding(
        &self,
        context: &WorkspaceContext,
        binding_id: &str,
        audit: &AuditEvent,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_code_binding(context, binding_id, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let binding_id = binding_id.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_code_binding(&context, &binding_id, &audit).await
                })
            }
        }
    }

    fn delete_service_repository(
        &self,
        context: &WorkspaceContext,
        relation_id: &str,
        audit: &AuditEvent,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_service_repository(context, relation_id, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let relation_id = relation_id.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_service_repository(&context, &relation_id, &audit).await
                })
            }
        }
    }

    fn delete_specification_code_binding(
        &self,
        context: &WorkspaceContext,
        specification_id: &str,
        audit: &AuditEvent,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_specification_code_binding(context, specification_id, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let specification_id = specification_id.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_specification_code_binding(&context, &specification_id, &audit).await
                })
            }
        }
    }

    fn delete_specification(
        &self,
        context: &WorkspaceContext,
        specification_id: &str,
        audit: &AuditEvent,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_specification(context, specification_id, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let specification_id = specification_id.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_specification(&context, &specification_id, &audit).await
                })
            }
        }
    }

    fn set_workspace_member_role(
        &self,
        context: &WorkspaceContext,
        actor_id: &str,
        role: &str,
        audit: &AuditEvent,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.set_workspace_member_role(context, actor_id, role, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let actor_id = actor_id.to_owned();
                let role = role.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.set_workspace_member_role(&context, &actor_id, &role, &audit).await
                })
            }
        }
    }

    fn revoke_workspace_member_with_audit(
        &self,
        context: &WorkspaceContext,
        actor_id: &str,
        audit: &AuditEvent,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.revoke_workspace_member_with_audit(context, actor_id, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let actor_id = actor_id.to_owned();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.revoke_workspace_member_with_audit(&context, &actor_id, &audit).await
                })
            }
        }
    }

    #[cfg(test)]
    fn revoke_workspace_member(
        &self,
        tenant_id: &str,
        workspace_id: &str,
        actor_id: &str,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.revoke_workspace_member(tenant_id, workspace_id, actor_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(_) => Err(PersistenceError::new("use revoke_workspace_member_with_audit for PostgreSQL")),
        }
    }

    fn update_specification_if_current_with_audit(
        &self,
        context: &WorkspaceContext,
        expected: &Specification,
        updated: &Specification,
        audit: Option<&AuditEvent>,
    ) -> Result<bool, PersistenceError> {
        self.update_specification_if_current_with_audit_and_snapshot(context, expected, updated, audit, None)
    }

    fn update_specification_if_current_with_audit_and_snapshot(
        &self,
        context: &WorkspaceContext,
        expected: &Specification,
        updated: &Specification,
        audit: Option<&AuditEvent>,
        snapshot: Option<&RepositorySnapshot>,
    ) -> Result<bool, PersistenceError> {
        self.update_specification_with_dbml_transition(context, expected, updated, audit, snapshot, None)
    }

    fn update_specification_with_dbml_transition(
        &self,
        context: &WorkspaceContext,
        expected: &Specification,
        updated: &Specification,
        audit: Option<&AuditEvent>,
        snapshot: Option<&RepositorySnapshot>,
        dbml: Option<&DbmlBindingTransition>,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => {
                store.update_specification_with_dbml_transition(context, expected, updated, audit, snapshot, dbml)
            }
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let expected = expected.clone();
                let updated = updated.clone();
                let audit = audit.cloned();
                let dbml = dbml.cloned();
                let snapshot = snapshot.cloned();
                run_postgres_future(store.clone(), move |store| async move {
                    store
                        .update_specification_with_dbml_transition(
                            &context,
                            &expected,
                            &updated,
                            audit.as_ref(),
                            snapshot.as_ref(),
                            dbml.as_ref(),
                        )
                        .await
                })
            }
        }
    }

    fn create_dbml_specification(
        &self,
        context: &WorkspaceContext,
        specification: &Specification,
        audit: &AuditEvent,
        idempotency: Option<(&str, &str, &str, &str, &str, &str)>,
        source: Option<&DbmlBindingTransition>,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.create_dbml_specification(context, specification, audit, idempotency, source),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let specification = specification.clone();
                let audit = audit.clone();
                let source = source.cloned();
                let idempotency = idempotency.map(|(a, b, c, d, e, f)| [a, b, c, d, e, f].map(str::to_owned));
                run_postgres_future(store.clone(), move |store| async move {
                    let idempotency = idempotency.as_ref().map(|values| {
                        let [key, tenant, workspace, fingerprint, resource, id] = values.each_ref().map(String::as_str);
                        (key, tenant, workspace, fingerprint, resource, id)
                    });
                    store
                        .create_dbml_specification(&context, &specification, &audit, idempotency, source.as_ref())
                        .await
                })
            }
        }
    }

    fn delete_dbml_specification_if_current(
        &self,
        context: &WorkspaceContext,
        specification: &Specification,
        audit: &AuditEvent,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.delete_dbml_specification_if_current(context, specification, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let specification = specification.clone();
                let audit = audit.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.delete_dbml_specification_if_current(&context, &specification, &audit).await
                })
            }
        }
    }

    fn dbml_sync_attempts(
        &self,
        context: &WorkspaceContext,
        spec_id: &str,
        binding: &SpecificationCodeBinding,
        successful_only: bool,
    ) -> Result<Vec<DbmlSyncRecord>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.dbml_sync_attempts(context, spec_id, binding, successful_only),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let spec_id = spec_id.to_owned();
                let binding = binding.clone();
                run_postgres_future(store.clone(), move |store| async move {
                    store.dbml_sync_attempts(&context, &spec_id, &binding, successful_only).await
                })
            }
        }
    }

    fn dbml_revision_source(
        &self,
        context: &WorkspaceContext,
        spec_id: &str,
        revision: i64,
    ) -> Result<Vec<DbmlSyncRecord>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.dbml_revision_source(context, spec_id, revision),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let spec_id = spec_id.to_owned();

                run_postgres_future(store.clone(), move |store| async move {
                    store.dbml_revision_source(&context, &spec_id, revision).await
                })
            }
        }
    }

    fn update_specification_code_binding_if_current_with_audit(
        &self,
        context: &WorkspaceContext,
        expected: &SpecificationCodeBinding,
        updated: &SpecificationCodeBinding,
        audit: Option<&AuditEvent>,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => {
                store.update_specification_code_binding_if_current_with_audit(context, expected, updated, audit)
            }
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let expected = expected.clone();
                let updated = updated.clone();
                let audit = audit.cloned();
                run_postgres_future(store.clone(), move |store| async move {
                    store
                        .update_specification_code_binding_if_current_with_audit(
                            &context,
                            &expected,
                            &updated,
                            audit.as_ref(),
                        )
                        .await
                })
            }
        }
    }

    fn update_service_if_current_with_audit(
        &self,
        context: &WorkspaceContext,
        expected: &Service,
        updated: &Service,
        audit: Option<&AuditEvent>,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.update_service_if_current_with_audit(context, expected, updated, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let expected = expected.clone();
                let updated = updated.clone();
                let audit = audit.cloned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.update_service_if_current_with_audit(&context, &expected, &updated, audit.as_ref()).await
                })
            }
        }
    }

    fn update_code_source_if_current_with_audit(
        &self,
        context: &WorkspaceContext,
        expected: &CodeSource,
        updated: &CodeSource,
        audit: Option<&AuditEvent>,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.update_code_source_if_current_with_audit(context, expected, updated, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let expected = expected.clone();
                let updated = updated.clone();
                let audit = audit.cloned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.update_code_source_if_current_with_audit(&context, &expected, &updated, audit.as_ref()).await
                })
            }
        }
    }

    fn update_code_binding_if_current_with_audit(
        &self,
        context: &WorkspaceContext,
        expected: &ServiceCodeBinding,
        updated: &ServiceCodeBinding,
        audit: Option<&AuditEvent>,
    ) -> Result<bool, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.update_code_binding_if_current_with_audit(context, expected, updated, audit),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let expected = expected.clone();
                let updated = updated.clone();
                let audit = audit.cloned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.update_code_binding_if_current_with_audit(&context, &expected, &updated, audit.as_ref()).await
                })
            }
        }
    }

    fn specification_revision_count(
        &self,
        context: &WorkspaceContext,
        specification_id: &str,
    ) -> Result<i64, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.specification_revision_count(context, specification_id),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let specification_id = specification_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.specification_revision_count(&context, &specification_id).await
                })
            }
        }
    }

    fn specification_revisions(
        &self,
        context: &WorkspaceContext,
        specification_id: &str,
        limit: usize,
        offset: usize,
    ) -> Result<Vec<SpecificationRevision>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.specification_revisions(context, specification_id, limit, offset),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let specification_id = specification_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.specification_revisions(&context, &specification_id, limit, offset).await
                })
            }
        }
    }

    fn specification_revision(
        &self,
        context: &WorkspaceContext,
        specification_id: &str,
        version: i64,
    ) -> Result<Option<SpecificationRevision>, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.specification_revision(context, specification_id, version),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                let specification_id = specification_id.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.specification_revision(&context, &specification_id, version).await
                })
            }
        }
    }

    #[cfg(test)]
    fn audit_event_count(&self, context: &WorkspaceContext) -> Result<i64, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.audit_event_count(context),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let context = context.clone();
                run_postgres_future(store.clone(), move |store| async move { store.audit_event_count(&context).await })
            }
        }
    }

    fn create_workspace_backup(
        &self,
        context: &WorkspaceContext,
        root: &FsPath,
        prefix: &str,
        retention: usize,
    ) -> Result<BackupArtifact, PersistenceError> {
        match self {
            Self::Sqlite(store) => store.create_workspace_backup(context, root, prefix, retention),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let root = root.to_path_buf();
                let prefix = prefix.to_owned();
                run_postgres_future(store.clone(), move |store| async move {
                    store.create_backup(root, &prefix, retention).await
                })
            }
        }
    }

    fn restore_workspace_from_path(
        &mut self,
        context: &WorkspaceContext,
        source: &FsPath,
    ) -> Result<(), PersistenceError> {
        match self {
            Self::Sqlite(store) => store.restore_workspace_from_path(context, source),
            #[cfg(feature = "postgres")]
            Self::Postgres(store) => {
                let source = source.to_path_buf();
                run_postgres_future(store.clone(), move |store| async move { store.restore_backup(source).await })
            }
        }
    }
}

#[cfg(feature = "postgres")]
fn run_postgres_future<T, F, Fut>(store: PostgresStore, operation: F) -> Result<T, PersistenceError>
where
    T: Send + 'static,
    F: FnOnce(PostgresStore) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = Result<T, PersistenceError>> + Send + 'static,
{
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|error| PersistenceError::new(error.to_string()))?;
        runtime.block_on(operation(store))
    })
    .join()
    .map_err(|error| PersistenceError::new(format!("PostgreSQL worker panicked: {error:?}")))?
}

impl ApiState {
    pub fn new(core: Core, store: SqliteStore) -> Self {
        Self {
            inner: Arc::new(Mutex::new(ApiInner { store: StoreBackend::sqlite(store), seed_core: Some(core) })),
            content_store: Arc::new(
                FileContentStore::new(test_content_root()).expect("content store root is writable"),
            ),
            backup_root: Arc::new(test_backup_root()),
            backup_storage: None,
            backup_retention: 10,
            metrics: Arc::new(ApiMetrics::storage_ready()),
            postgres_backend: false,
            repository_validation: false,
            public_origin: None,
            webhook_secret: None,
            request_agent: Arc::new(request_agent::AgentRuntime::default()),
        }
    }

    fn from_store(store: SqliteStore) -> Self {
        let backup_root = store
            .database_path()
            .and_then(|path| path.parent().map(|parent| parent.join("specx-backups")))
            .unwrap_or_else(test_backup_root);
        Self {
            inner: Arc::new(Mutex::new(ApiInner { store: StoreBackend::sqlite(store), seed_core: None })),
            content_store: Arc::new(
                FileContentStore::new(backup_root.join("../specx-content")).expect("content store root is writable"),
            ),
            backup_root: Arc::new(backup_root),
            backup_storage: None,
            backup_retention: 10,
            metrics: Arc::new(ApiMetrics::storage_ready()),
            postgres_backend: false,
            repository_validation: true,
            public_origin: None,
            webhook_secret: None,
            request_agent: Arc::new(request_agent::AgentRuntime::default()),
        }
    }

    fn from_store_with_backup_root(store: SqliteStore, backup_root: impl AsRef<FsPath>) -> Self {
        let backup_root = backup_root.as_ref().to_path_buf();
        Self {
            inner: Arc::new(Mutex::new(ApiInner { store: StoreBackend::sqlite(store), seed_core: None })),
            content_store: Arc::new(
                FileContentStore::new(backup_root.join("../specx-content")).expect("content store root is writable"),
            ),
            backup_root: Arc::new(backup_root),
            backup_storage: None,
            backup_retention: 10,
            metrics: Arc::new(ApiMetrics::storage_ready()),
            postgres_backend: false,
            repository_validation: true,
            public_origin: None,
            webhook_secret: None,
            request_agent: Arc::new(request_agent::AgentRuntime::default()),
        }
    }

    pub fn open(path: impl AsRef<std::path::Path>) -> Result<Self, PersistenceError> {
        Ok(Self::from_store(SqliteStore::open(path)?))
    }

    #[cfg(feature = "postgres")]
    pub async fn open_postgres(url: &str, max_pool_size: usize) -> Result<Self, PersistenceError> {
        Self::open_postgres_with_backup_root(url, max_pool_size, test_backup_root()).await
    }

    #[cfg(feature = "postgres")]
    pub async fn open_postgres_with_backup_root(
        url: &str,
        max_pool_size: usize,
        backup_root: impl AsRef<FsPath>,
    ) -> Result<Self, PersistenceError> {
        let store = PostgresStore::connect(url, max_pool_size).await?;
        Ok(Self {
            inner: Arc::new(Mutex::new(ApiInner { store: StoreBackend::postgres(store), seed_core: None })),
            content_store: Arc::new(
                FileContentStore::new(backup_root.as_ref().join("../specx-content"))
                    .expect("content store root is writable"),
            ),
            backup_root: Arc::new(backup_root.as_ref().to_path_buf()),
            backup_storage: None,
            backup_retention: 10,
            metrics: Arc::new(ApiMetrics::storage_ready()),
            postgres_backend: true,
            repository_validation: true,
            public_origin: None,
            webhook_secret: None,
            request_agent: Arc::new(request_agent::AgentRuntime::default()),
        })
    }

    /// Administrator grants for private origins; public destinations remain available.
    pub fn with_request_agent_origins(mut self, origins: Vec<String>) -> Result<Self, PersistenceError> {
        self.request_agent = Arc::new(
            request_agent::AgentRuntime::new(origins)
                .map_err(|_| PersistenceError::new("invalid request Agent origin policy"))?,
        );
        Ok(self)
    }

    /// Pin browser write requests to the origin published by a reverse proxy.
    /// This avoids trusting forwarded headers when the proxy's public authority
    /// differs from the authority seen by the API process.
    pub fn with_public_origin(mut self, origin: &str) -> Result<Self, PersistenceError> {
        self.public_origin = Some(parse_public_origin(origin.trim()).ok_or_else(|| {
            PersistenceError::new(
                "SPECX_PUBLIC_ORIGIN must be an absolute http(s) origin without a path, query, or credentials",
            )
        })?);
        Ok(self)
    }

    /// Configure the shared secret used by repository webhook requests. The
    /// secret remains in process memory and is never persisted in the catalog.
    pub fn with_webhook_secret(mut self, secret: Option<String>) -> Self {
        self.webhook_secret = secret.filter(|value| !value.trim().is_empty()).map(Arc::new);
        self
    }

    pub(crate) fn webhook_secret(&self) -> Option<&str> {
        self.webhook_secret.as_deref().map(String::as_str)
    }

    pub(crate) async fn controller_task(&self, task_id: &str) -> Result<Option<ControllerTask>, PersistenceError> {
        let inner = self.inner.lock().await;
        inner.store.controller_task(task_id)
    }

    pub(crate) async fn enqueue_repository_task(
        &self,
        context: &WorkspaceContext,
        repository_id: &str,
    ) -> Result<String, PersistenceError> {
        let now = Utc::now().to_rfc3339();
        let task = ControllerTask {
            id: format!(
                "repository-{:x}",
                Sha256::digest(format!("{}\0{}\0{}", context.tenant_id, context.workspace_id, repository_id))
            ),
            tenant_id: context.tenant_id.clone(),
            workspace_id: context.workspace_id.clone(),
            controller_id: "repository-controller".into(),
            resource_kind: "Repository".into(),
            resource_id: repository_id.to_owned(),
            generation: 1,
            deduplication_key: repository_id.to_owned(),
            status: "pending".into(),
            attempts: 0,
            next_run_at: now.clone(),
            lease_until: None,
            last_error: None,
            created_at: now,
            updated_at: Utc::now().to_rfc3339(),
        };
        let inner = self.inner.lock().await;
        inner.store.enqueue_controller_task(&task)?;
        Ok(task.id)
    }

    /// Claim and process a bounded number of durable controller tasks. Hosts
    /// call this from a periodic worker; a lease makes crashed processes safe
    /// to recover after the lease expires.
    pub async fn run_controller_once(&self, limit: usize) -> Result<usize, PersistenceError> {
        let now = Utc::now();
        let lease_until = (now + chrono::Duration::seconds(60)).to_rfc3339();
        let now_text = now.to_rfc3339();
        let tasks = {
            let inner = self.inner.lock().await;
            inner.store.claim_due_controller_tasks(&now_text, &lease_until, limit)?
        };
        let mut processed = 0;
        for task in tasks {
            let result = resources::process_controller_task(self, &task).await;
            let completed_at = Utc::now().to_rfc3339();
            let inner = self.inner.lock().await;
            match result {
                Ok(()) => {
                    inner.store.complete_controller_task(&task.id, &completed_at)?;
                }
                Err(error) => {
                    let retry = task.attempts < 5;
                    let delay = chrono::Duration::seconds((task.attempts.max(1) * 5).min(300));
                    let next_run_at = (Utc::now() + delay).to_rfc3339();
                    inner.store.fail_controller_task(
                        &task.id,
                        retry,
                        "controller reconciliation failed",
                        &next_run_at,
                        &completed_at,
                    )?;
                    tracing::warn!(task_id = %task.id, retry, error = ?error, "controller task failed");
                }
            }
            processed += 1;
        }
        Ok(processed)
    }

    pub async fn run_repository_poller_once(&self, limit: usize) -> Result<usize, PersistenceError> {
        let now = Utc::now();
        let now_text = now.to_rfc3339();
        let schedules = {
            let inner = self.inner.lock().await;
            inner.store.due_repository_sync_schedules(&now_text, limit)?
        };
        let mut enqueued = 0;
        for schedule in schedules {
            let context = WorkspaceContext {
                tenant_id: schedule.tenant_id.clone(),
                workspace_id: schedule.workspace_id.clone(),
                actor_id: "specx-poller".into(),
            };
            self.enqueue_repository_task(&context, &schedule.repository_id).await?;
            let next = (now + chrono::Duration::seconds(schedule.interval_seconds.max(30))).to_rfc3339();
            let inner = self.inner.lock().await;
            inner.store.advance_repository_sync_schedule(&schedule.id, &next, &now_text)?;
            enqueued += 1;
        }
        Ok(enqueued)
    }

    /// Whether this API state uses the shared PostgreSQL backend. Local
    /// SQLite snapshots are intentionally unavailable for that mode until the
    /// managed PostgreSQL backup job is configured by the host.
    pub fn uses_postgres(&self) -> bool {
        self.postgres_backend
    }

    pub fn has_shared_backup_storage(&self) -> bool {
        self.backup_storage.is_some()
    }

    /// Persist only the digest of a specX bearer session. The API facade owns
    /// this lifecycle so SQLite and PostgreSQL deployments share the same
    /// revocation semantics.
    pub async fn create_web_session(
        &self,
        token_hash: String,
        actor_id: String,
        expires_at: String,
        created_at: String,
    ) -> Result<(), PersistenceError> {
        let session = WebSession { token_hash, actor_id, expires_at, revoked_at: None, created_at };
        let inner = self.inner.lock().await;
        match &inner.store {
            StoreBackend::Sqlite(store) => store.create_web_session(&session),
            #[cfg(feature = "postgres")]
            StoreBackend::Postgres(store) => {
                run_postgres_future(store.clone(), move |store| async move { store.create_web_session(&session).await })
            }
        }
    }

    pub async fn web_session_is_active(&self, token_hash: String, now: String) -> Result<bool, PersistenceError> {
        let inner = self.inner.lock().await;
        match &inner.store {
            StoreBackend::Sqlite(store) => store.web_session_is_active(&token_hash, &now),
            #[cfg(feature = "postgres")]
            StoreBackend::Postgres(store) => run_postgres_future(store.clone(), move |store| async move {
                store.web_session_is_active(&token_hash, &now).await
            }),
        }
    }

    pub async fn web_session_actor_id(
        &self,
        token_hash: String,
        now: String,
    ) -> Result<Option<String>, PersistenceError> {
        let inner = self.inner.lock().await;
        match &inner.store {
            StoreBackend::Sqlite(store) => store.web_session_actor_id(&token_hash, &now),
            #[cfg(feature = "postgres")]
            StoreBackend::Postgres(store) => run_postgres_future(store.clone(), move |store| async move {
                store.web_session_actor_id(&token_hash, &now).await
            }),
        }
    }

    pub async fn revoke_web_session(&self, token_hash: String, revoked_at: String) -> Result<bool, PersistenceError> {
        let inner = self.inner.lock().await;
        match &inner.store {
            StoreBackend::Sqlite(store) => store.revoke_web_session(&token_hash, &revoked_at),
            #[cfg(feature = "postgres")]
            StoreBackend::Postgres(store) => run_postgres_future(store.clone(), move |store| async move {
                store.revoke_web_session(&token_hash, &revoked_at).await
            }),
        }
    }

    pub async fn revoke_other_web_sessions(
        &self,
        token_hash: String,
        revoked_at: String,
    ) -> Result<u64, PersistenceError> {
        let inner = self.inner.lock().await;
        match &inner.store {
            StoreBackend::Sqlite(store) => store.revoke_other_web_sessions(&token_hash, &revoked_at),
            #[cfg(feature = "postgres")]
            StoreBackend::Postgres(store) => run_postgres_future(store.clone(), move |store| async move {
                store.revoke_other_web_sessions(&token_hash, &revoked_at).await
            }),
        }
    }

    pub fn with_backup_retention(mut self, retention: usize) -> Result<Self, PersistenceError> {
        if retention == 0 {
            return Err(PersistenceError::new("specX backup retention must be at least one"));
        }
        self.backup_retention = retention;
        Ok(self)
    }

    pub async fn with_backup_storage_from_env(mut self) -> Result<Self, PersistenceError> {
        if let Some(storage) = BackupStorage::from_env()? {
            storage.validate().await?;
            self.backup_storage = Some(Arc::new(storage));
        }
        Ok(self)
    }

    #[cfg(feature = "postgres")]
    /// Rebuild the PostgreSQL pool after mounted TLS credentials have been
    /// rotated. The caller controls when the new certificate files become
    /// visible, so no secret material is copied into API state.
    pub async fn reload_postgres_credentials(&self, max_pool_size: usize) -> Result<(), PersistenceError> {
        let mut inner = self.inner.lock().await;
        match &mut inner.store {
            StoreBackend::Postgres(store) => store.reload_credentials(max_pool_size).await,
            StoreBackend::Sqlite(_) => Err(PersistenceError::new("PostgreSQL backend is not configured")),
        }
    }

    pub fn open_with_backup_root(
        path: impl AsRef<FsPath>,
        backup_root: impl AsRef<FsPath>,
    ) -> Result<Self, PersistenceError> {
        Ok(Self::from_store_with_backup_root(SqliteStore::open(path)?, backup_root))
    }

    pub async fn create_workspace_backup_snapshot(
        &self,
        context: &WorkspaceContext,
        retention: usize,
    ) -> Result<specx_core::persistence::BackupArtifact, PersistenceError> {
        let prefix = backup_prefix(context);
        let inner = self.inner.lock().await;
        let artifact = inner.store.create_workspace_backup(context, self.backup_root.as_ref(), &prefix, retention);
        drop(inner);
        let artifact = artifact.inspect_err(|_| {
            self.metrics.backup_creation_failures_total.fetch_add(1, Ordering::Relaxed);
        })?;
        if self.backup_storage.is_some() {
            let file_name =
                backup_file_name(&artifact.path).ok_or_else(|| PersistenceError::new("backup file name is invalid"))?;
            if let Err(error) = self
                .put_shared_backup(prefix, file_name, artifact.path.clone(), artifact.sha256.clone(), retention)
                .await
            {
                self.metrics.backup_creation_failures_total.fetch_add(1, Ordering::Relaxed);
                return Err(error);
            }
        }
        Ok(artifact)
    }

    #[allow(unused_variables)]
    async fn put_shared_backup(
        &self,
        scope_prefix: String,
        file_name: String,
        source: PathBuf,
        sha256: String,
        retention: usize,
    ) -> Result<(), PersistenceError> {
        let Some(storage) = self.backup_storage.clone() else {
            return Ok(());
        };
        #[cfg(not(feature = "s3-backup"))]
        {
            let _ = storage;
            Err(PersistenceError::new("shared S3 backup storage requires the s3-backup feature"))
        }
        #[cfg(feature = "s3-backup")]
        {
            #[cfg(feature = "postgres")]
            if self.postgres_backend {
                let store = {
                    let inner = self.inner.lock().await;
                    match &inner.store {
                        StoreBackend::Postgres(store) => store.clone(),
                        StoreBackend::Sqlite(_) => {
                            return Err(PersistenceError::new("PostgreSQL backup lock requested for SQLite backend"));
                        }
                    }
                };
                let lock_key = backup_retention_lock_key(&scope_prefix);
                return run_postgres_future(store, move |store| async move {
                    store
                        .with_backup_retention_lock(lock_key, move || async move {
                            storage.put_backup(&scope_prefix, &file_name, &source, &sha256, retention).await
                        })
                        .await
                });
            }
            storage.put_backup(&scope_prefix, &file_name, &source, &sha256, retention).await
        }
    }

    #[allow(unused_variables)]
    async fn list_shared_backups(
        &self,
        scope_prefix: String,
        extension: &'static str,
    ) -> Result<Vec<BackupObject>, PersistenceError> {
        let Some(storage) = self.backup_storage.clone() else {
            return Ok(Vec::new());
        };
        #[cfg(not(feature = "s3-backup"))]
        {
            let _ = storage;
            Err(PersistenceError::new("shared S3 backup storage requires the s3-backup feature"))
        }
        #[cfg(feature = "s3-backup")]
        {
            #[cfg(feature = "postgres")]
            if self.postgres_backend {
                let store = {
                    let inner = self.inner.lock().await;
                    match &inner.store {
                        StoreBackend::Postgres(store) => store.clone(),
                        StoreBackend::Sqlite(_) => {
                            return Err(PersistenceError::new("PostgreSQL backup lock requested for SQLite backend"));
                        }
                    }
                };
                let lock_key = backup_retention_lock_key(&scope_prefix);
                return run_postgres_future(store, move |store| async move {
                    store
                        .with_backup_retention_lock(lock_key, move || async move {
                            storage.list_backups(&scope_prefix, extension).await
                        })
                        .await
                });
            }
            storage.list_backups(&scope_prefix, extension).await
        }
    }

    #[allow(unused_variables)]
    async fn restore_shared_backup(
        &self,
        scope_prefix: String,
        file_name: String,
        destination: PathBuf,
    ) -> Result<(), PersistenceError> {
        let Some(storage) = self.backup_storage.clone() else {
            return Err(PersistenceError::new("shared backup storage is not configured"));
        };
        #[cfg(not(feature = "s3-backup"))]
        {
            let _ = storage;
            Err(PersistenceError::new("shared S3 backup storage requires the s3-backup feature"))
        }
        #[cfg(feature = "s3-backup")]
        {
            #[cfg(feature = "postgres")]
            if self.postgres_backend {
                let store = {
                    let inner = self.inner.lock().await;
                    match &inner.store {
                        StoreBackend::Postgres(store) => store.clone(),
                        StoreBackend::Sqlite(_) => {
                            return Err(PersistenceError::new("PostgreSQL backup lock requested for SQLite backend"));
                        }
                    }
                };
                let lock_key = backup_retention_lock_key(&scope_prefix);
                return run_postgres_future(store, move |store| async move {
                    store
                        .with_backup_retention_lock(lock_key, move || async move {
                            storage.restore_backup(&scope_prefix, &file_name, &destination).await
                        })
                        .await
                });
            }
            storage.restore_backup(&scope_prefix, &file_name, &destination).await
        }
    }

    pub async fn create_default_workspace_backup_snapshot(
        &self,
        retention: usize,
    ) -> Result<specx_core::persistence::BackupArtifact, PersistenceError> {
        self.create_workspace_backup_snapshot(
            &WorkspaceContext {
                tenant_id: "specx-web".to_string(),
                workspace_id: "default".to_string(),
                actor_id: "specx-web-system".to_string(),
            },
            retention,
        )
        .await
    }

    /// Delete expired pending invitations across the configured backend.
    /// The operation is host-triggered so deployments can choose the interval.
    pub async fn purge_expired_workspace_invitations(&self, now: &str) -> Result<u64, PersistenceError> {
        let inner = self.inner.lock().await;
        record_invitation_cleanup_result(&self.metrics, inner.store.purge_expired_workspace_invitations(now))
    }
}

#[cfg(all(feature = "postgres", feature = "s3-backup"))]
fn backup_retention_lock_key(scope_prefix: &str) -> (i32, i32) {
    let digest = Sha256::digest(scope_prefix.as_bytes());
    (
        i32::from_be_bytes(digest[..4].try_into().expect("SHA-256 prefix has four bytes")),
        i32::from_be_bytes(digest[4..8].try_into().expect("SHA-256 prefix has four bytes")),
    )
}

fn record_invitation_cleanup_result(
    metrics: &ApiMetrics,
    result: Result<u64, PersistenceError>,
) -> Result<u64, PersistenceError> {
    match result {
        Ok(purged) => {
            metrics.invitations_expired_total.fetch_add(purged, Ordering::Relaxed);
            Ok(purged)
        }
        Err(error) => {
            metrics.invitation_cleanup_failures_total.fetch_add(1, Ordering::Relaxed);
            Err(error)
        }
    }
}

async fn authorize_request(State(state): State<ApiState>, mut request: Request, next: Next) -> Response {
    state.metrics.requests_total.fetch_add(1, Ordering::Relaxed);
    let request_id = request
        .headers()
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 100
                && value.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
        })
        .map(ToOwned::to_owned)
        .unwrap_or_else(generate_request_id);
    if let Ok(value) = HeaderValue::from_str(&request_id) {
        request.headers_mut().insert("x-request-id", value);
    }
    let result = if matches!(request.uri().path(), "/health" | "/ready" | "/openapi.json") {
        next.run(request).await
    } else if request.uri().path().starts_with("/webhooks/repositories/")
        || request.uri().path().starts_with("/mock/openapi/")
        || (is_read_method(request.method()) && request.uri().path().starts_with("/public/openapi/"))
    {
        // Repository webhooks authenticate with their HMAC signature in the
        // handler and deliberately do not require a browser workspace session.
        next.run(request).await
    } else if state.metrics.ready.load(Ordering::Acquire) == 0 {
        ApiError::NotReady.into_response()
    } else if !write_origin_allowed(request.headers(), request.method(), state.public_origin.as_ref()) {
        ApiError::OriginRejected.into_response()
    } else if request.method() == axum::http::Method::POST && request.uri().path() == "/invitations/accept" {
        match invitation_actor_context(request.headers()) {
            Err(error) => error.into_response(),
            Ok(mut context) => {
                context.workspace_id = "__invitation_accept__".to_owned();
                match allow_request(&state, &context).await {
                    Ok(true) => next.run(request).await,
                    Ok(false) => ApiError::RateLimited.into_response(),
                    Err(error) => ApiError::Persistence(error).into_response(),
                }
            }
        }
    } else {
        match request_context(request.headers()) {
            Err(error) => error.into_response(),
            Ok(context) => {
                let is_workspace_directory =
                    request.method() == axum::http::Method::GET && request.uri().path() == "/workspaces";
                if is_workspace_directory {
                    let bootstrap_result =
                        if context.workspace_id == "default" && context.actor_id != "specx-web-anonymous" {
                            let inner = state.inner.lock().await;
                            inner.store.authorize_workspace(&context).map(|_| ())
                        } else {
                            Ok(())
                        };
                    let mut directory_context = context;
                    directory_context.workspace_id = "__workspace_directory__".into();
                    match bootstrap_result {
                        Err(error) => ApiError::Persistence(error).into_response(),
                        Ok(()) => match allow_request(&state, &directory_context).await {
                            Ok(false) => ApiError::RateLimited.into_response(),
                            Err(error) => ApiError::Persistence(error).into_response(),
                            Ok(true) => next.run(request).await,
                        },
                    }
                } else {
                    let authorization = {
                        let inner = state.inner.lock().await;
                        match inner.store.authorize_workspace(&context) {
                            Ok(true) => inner.store.workspace_member_role(&context, &context.actor_id),
                            Ok(false) => Ok(None),
                            Err(error) => Err(error),
                        }
                    };
                    match authorization {
                        Ok(None) => ApiError::Forbidden.into_response(),
                        Err(error) => ApiError::Persistence(error).into_response(),
                        Ok(Some(role)) => match allow_request(&state, &context).await {
                            Ok(false) => ApiError::RateLimited.into_response(),
                            Err(error) => ApiError::Persistence(error).into_response(),
                            Ok(true) if !is_read_method(request.method()) && !can_write(role.as_str()) => {
                                ApiError::Forbidden.into_response()
                            }
                            Ok(true) => next.run(request).await,
                        },
                    }
                }
            }
        }
    };
    apply_security_headers(result, &request_id)
}

fn is_read_method(method: &axum::http::Method) -> bool {
    matches!(*method, axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS)
}

fn write_origin_allowed(
    headers: &HeaderMap,
    method: &axum::http::Method,
    public_origin: Option<&PublicOrigin>,
) -> bool {
    if is_read_method(method) {
        return true;
    }
    if headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| matches!(value, "cross-site" | "cross-origin"))
    {
        return false;
    }
    let mut origins = headers.get_all(ORIGIN).iter();
    let Some(origin) = origins.next() else {
        return true;
    };
    if origins.next().is_some() {
        return false;
    }
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    if let Some(public_origin) = public_origin {
        return parse_public_origin(origin).as_ref() == Some(public_origin);
    }
    let Some(host) = headers.get(HOST).and_then(|value| value.to_str().ok()) else {
        return false;
    };
    if parse_public_origin(origin).is_none() {
        return false;
    }
    origin
        .parse::<axum::http::Uri>()
        .ok()
        .and_then(|uri| uri.authority().cloned())
        .is_some_and(|authority| authority.as_str().eq_ignore_ascii_case(host))
}

fn parse_public_origin(value: &str) -> Option<PublicOrigin> {
    let uri = value.parse::<axum::http::Uri>().ok()?;
    let scheme = uri.scheme_str()?.to_ascii_lowercase();
    if !matches!(scheme.as_str(), "http" | "https") {
        return None;
    }
    if uri.path_and_query().is_some_and(|path| path.as_str() != "/") {
        return None;
    }
    let authority = uri.authority()?;
    if authority.as_str().contains('@') || authority.host().is_empty() {
        return None;
    }
    let port = authority.port_u16();
    if authority.port().is_some() && port.is_none() {
        return None;
    }
    let default_port = matches!((scheme.as_str(), port), ("http", Some(80)) | ("https", Some(443)));
    let host = authority.host().to_ascii_lowercase();
    let authority = match port.filter(|_| !default_port) {
        Some(port) => format!("{host}:{port}"),
        None => host,
    };
    Some(PublicOrigin { scheme, authority })
}

fn can_write(role: &str) -> bool {
    matches!(role, "owner" | "admin" | "editor")
}

fn can_manage_members(role: &str) -> bool {
    matches!(role, "owner" | "admin")
}

fn service_cursor_filter_digest(search: &str, tag_ids: &[Id], include_archived: bool) -> String {
    let payload =
        serde_json::to_vec(&(search, tag_ids, include_archived)).expect("service cursor filter is serializable");
    format!("{:x}", Sha256::digest(payload))
}

fn encode_service_cursor(search: &str, tag_ids: &[Id], include_archived: bool, offset: usize) -> String {
    format!("v1-{}-{:x}", service_cursor_filter_digest(search, tag_ids, include_archived), offset)
}

fn decode_service_cursor(cursor: &str, search: &str, tag_ids: &[Id], include_archived: bool) -> Option<usize> {
    let mut parts = cursor.split('-');
    if parts.next()? != "v1" || parts.next()? != service_cursor_filter_digest(search, tag_ids, include_archived) {
        return None;
    }
    let offset = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    usize::from_str_radix(offset, 16).ok()
}

fn generate_request_id() -> String {
    let sequence = REQUEST_ID_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let time =
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |duration| duration.as_micros());
    format!("sx-{time:x}-{sequence:x}")
}

async fn allow_request(state: &ApiState, context: &WorkspaceContext) -> Result<bool, PersistenceError> {
    const WINDOW_SECONDS: i64 = 60;
    const LIMIT: u32 = 300;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs().min(i64::MAX as u64) as i64)
        .unwrap_or_default();
    let inner = state.inner.lock().await;
    inner.store.consume_rate_limit(context, now, WINDOW_SECONDS, LIMIT)
}

fn apply_security_headers(mut response: Response, request_id: &str) -> Response {
    let headers = response.headers_mut();
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert("cache-control", HeaderValue::from_static("no-store"));
    headers.insert(
        "content-security-policy",
        HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'; base-uri 'none'"),
    );
    if let Ok(value) = HeaderValue::from_str(request_id) {
        headers.insert("x-request-id", value);
    }
    response
}

fn load_core(inner: &mut ApiInner, context: &WorkspaceContext) -> Result<Core, ApiError> {
    match inner.seed_core.as_ref() {
        Some(core) => Ok(core.clone()),
        None => inner.store.load_core(context).map_err(ApiError::from),
    }
}

fn request_context(headers: &HeaderMap) -> Result<WorkspaceContext, ApiError> {
    let value = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.trim().is_empty())
            .map(ToOwned::to_owned)
    };
    let tenant_id = value("x-specx-tenant-id").ok_or(ApiError::Unauthorized)?;
    let workspace_id = value("x-specx-workspace-id").ok_or(ApiError::Unauthorized)?;
    let actor_id = value("x-specx-actor-id").ok_or(ApiError::Unauthorized)?;
    Ok(WorkspaceContext { tenant_id, workspace_id, actor_id })
}

fn invitation_actor_context(headers: &HeaderMap) -> Result<WorkspaceContext, ApiError> {
    let value = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
    };
    Ok(WorkspaceContext {
        tenant_id: value("x-specx-tenant-id").ok_or(ApiError::Unauthorized)?,
        workspace_id: String::new(),
        actor_id: value("x-specx-actor-id").ok_or(ApiError::Unauthorized)?,
    })
}

fn idempotency_descriptor<T: Serialize>(
    headers: &HeaderMap,
    context: &WorkspaceContext,
    operation: &str,
    input: &T,
) -> Result<Option<(String, String)>, ApiError> {
    let Some(key) = headers.get("idempotency-key").and_then(|value| value.to_str().ok()) else {
        return Ok(None);
    };
    let key = key.trim();
    if key.is_empty()
        || key.len() > 200
        || !key.bytes().all(|byte| byte.is_ascii_graphic() && byte != b'/' && byte != b'\\')
    {
        return Err(ApiError::InvalidQuery);
    }
    let payload = serde_json::to_vec(input).map_err(|_| ApiError::InvalidQuery)?;
    let fingerprint = format!("sha256:{:x}", Sha256::digest(payload));
    let scope_material =
        format!("{}\0{}\0{}\0{}\0{}", context.tenant_id, context.workspace_id, context.actor_id, operation, key);
    let scoped_key = format!("sx:{:x}", Sha256::digest(scope_material.as_bytes()));
    Ok(Some((scoped_key, fingerprint)))
}

fn check_idempotency(
    store: &StoreBackend,
    descriptor: Option<&(String, String)>,
) -> Result<Option<IdempotencyRecord>, ApiError> {
    let Some((key, fingerprint)) = descriptor else {
        return Ok(None);
    };
    match store.load_idempotency(key)? {
        None => Ok(None),
        Some(record) if record.fingerprint == *fingerprint => Ok(Some(record)),
        Some(_) => Err(ApiError::IdempotencyConflict),
    }
}

fn durable_idempotency<'a>(
    descriptor: Option<&'a (String, String)>,
    context: &'a WorkspaceContext,
    resource_type: &'a str,
    resource_id: &'a str,
) -> Option<(&'a str, &'a str, &'a str, &'a str, &'a str, &'a str)> {
    descriptor.map(|(key, fingerprint)| {
        (
            key.as_str(),
            context.tenant_id.as_str(),
            context.workspace_id.as_str(),
            fingerprint.as_str(),
            resource_type,
            resource_id,
        )
    })
}

#[derive(Debug)]
pub enum ApiError {
    Unauthorized,
    Forbidden,
    NotFound,
    OriginRejected,
    RateLimited,
    NotReady,
    InvalidQuery,
    InvalidInput,
    Conflict,
    LastOwnerRequired,
    IdempotencyConflict,
    PreconditionRequired,
    PreconditionFailed,
    RepositorySyncFailed,
    DbmlSourceChanged,
    DbmlFileMissing,
    RepositoryAuthFailed,
    RepositoryRefNotFound,
    RepositoryUnreachable,
    Core(CoreError),
    Persistence(PersistenceError),
}

impl From<CoreError> for ApiError {
    fn from(error: CoreError) -> Self {
        Self::Core(error)
    }
}
impl From<PersistenceError> for ApiError {
    fn from(error: PersistenceError) -> Self {
        Self::Persistence(error)
    }
}

impl From<GitProviderError> for ApiError {
    fn from(error: GitProviderError) -> Self {
        tracing::warn!(code = error.code(), "repository synchronization failed");
        match error.failure_class() {
            GitFailureClass::Authentication => Self::RepositoryAuthFailed,
            GitFailureClass::RefNotFound => Self::RepositoryRefNotFound,
            GitFailureClass::Unreachable => Self::RepositoryUnreachable,
            GitFailureClass::Other => Self::RepositorySyncFailed,
        }
    }
}

impl ApiError {
    fn kind(&self) -> ErrorKind {
        match self {
            Self::Unauthorized => ErrorKind::Unauthorized,
            Self::Forbidden => ErrorKind::Forbidden,
            Self::NotFound => ErrorKind::NotFound,
            Self::OriginRejected => ErrorKind::OriginRejected,
            Self::RateLimited => ErrorKind::RateLimited,
            Self::NotReady => ErrorKind::NotReady,
            Self::InvalidQuery => ErrorKind::InvalidQuery,
            Self::InvalidInput => ErrorKind::InvalidInput,
            Self::Conflict => ErrorKind::Conflict,
            Self::LastOwnerRequired => ErrorKind::LastOwnerRequired,
            Self::IdempotencyConflict => ErrorKind::IdempotencyConflict,
            Self::PreconditionRequired => ErrorKind::PreconditionRequired,
            Self::PreconditionFailed => ErrorKind::PreconditionFailed,
            Self::RepositorySyncFailed => ErrorKind::RepositorySyncFailed,
            Self::RepositoryAuthFailed => ErrorKind::RepositoryAuthFailed,
            Self::RepositoryRefNotFound => ErrorKind::RepositoryRefNotFound,
            Self::RepositoryUnreachable => ErrorKind::RepositoryUnreachable,
            Self::DbmlSourceChanged => ErrorKind::DbmlSourceChanged,
            Self::DbmlFileMissing => ErrorKind::DbmlFileMissing,
            Self::Core(error) => ErrorKind::from(error.clone()),
            Self::Persistence(error) => {
                tracing::error!(error = ?error, "storage operation failed");
                ErrorKind::Internal
            }
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        self.kind().into_response()
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod dbml_tests;

#[cfg(test)]
mod publication_tests;
