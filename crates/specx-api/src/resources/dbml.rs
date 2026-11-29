use super::*;
use specx_formats::dbml;
use specx_types::ServiceRepository;

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct DbmlValidationRequest {
    content: String,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct DbmlDiagnostic {
    code: &'static str,
    line: usize,
    column: usize,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct DbmlValidationResponse {
    #[schema(value_type = Option<Object>)]
    model: Option<dbml::Model>,
    diagnostics: Vec<DbmlDiagnostic>,
}

impl DbmlValidationResponse {
    fn parse(content: &str) -> Self {
        match dbml::parse(content) {
            Ok(model) => Self { model: Some(model), diagnostics: Vec::new() },
            Err(error) => Self {
                model: None,
                diagnostics: vec![DbmlDiagnostic { code: error.code, line: error.line, column: error.column }],
            },
        }
    }
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct DbmlRepositoryPreview {
    commit: String,
    #[serde(flatten)]
    validation: DbmlValidationResponse,
}

pub(super) struct DbmlRepositorySource {
    pub repository: ServiceRepository,
    pub snapshot: RepositorySnapshot,
    pub content: String,
}

#[utoipa::path(
    post,
    path = "/services/{service_id}/dbml/validate",
    params(("service_id" = String, Path)),
    request_body = DbmlValidationRequest,
    responses((status = 200, body = DbmlValidationResponse), (status = 404, body = ErrorResponse), (status = 403, body = ErrorResponse)),
    tag = "catalog"
)]
pub(super) async fn validate_dbml(
    State(state): State<ApiState>,
    Path(service_id): Path<Id>,
    headers: HeaderMap,
    Json(input): Json<DbmlValidationRequest>,
) -> Result<Json<DbmlValidationResponse>, ApiError> {
    let context = request_context(&headers)?;
    {
        let mut inner = state.inner.lock().await;
        let core = load_core(&mut inner, &context)?;
        if !core.list_services(&context).iter().any(|service| service.id == service_id) {
            return Err(ApiError::NotFound);
        }
    }
    Ok(Json(DbmlValidationResponse::parse(&input.content)))
}

#[utoipa::path(
    get,
    path = "/specifications/{specification_id}/revisions/{version}/dbml-model",
    params(("specification_id" = String, Path), ("version" = i64, Path)),
    responses((status = 200, body = DbmlValidationResponse), (status = 404, body = ErrorResponse)),
    tag = "catalog"
)]
pub(super) async fn get_dbml_model(
    State(state): State<ApiState>,
    Path((specification_id, version)): Path<(Id, i64)>,
    headers: HeaderMap,
) -> Result<Json<DbmlValidationResponse>, ApiError> {
    let context = request_context(&headers)?;
    let revision = {
        let mut inner = state.inner.lock().await;
        let core = load_core(&mut inner, &context)?;
        if !core
            .list_specifications(&context)
            .iter()
            .any(|spec| spec.id == specification_id && spec.kind == SpecificationKind::Dbml)
        {
            return Err(ApiError::NotFound);
        }
        inner.store.specification_revision(&context, &specification_id, version)?.ok_or(ApiError::NotFound)?
    };
    Ok(Json(DbmlValidationResponse::parse(&revision.content)))
}

#[utoipa::path(
    post,
    path = "/services/{service_id}/dbml/repository-preview",
    params(("service_id" = String, Path)),
    request_body = CreateSpecificationSourceRequest,
    responses((status = 200, body = DbmlRepositoryPreview), (status = 404, body = ErrorResponse), (status = 422, body = ErrorResponse), (status = 502, body = ErrorResponse)),
    tag = "code"
)]
pub(super) async fn preview_repository_dbml(
    State(state): State<ApiState>,
    Path(service_id): Path<Id>,
    headers: HeaderMap,
    Json(input): Json<CreateSpecificationSourceRequest>,
) -> Result<Json<DbmlRepositoryPreview>, ApiError> {
    let context = request_context(&headers)?;
    let source = load_dbml_source(&state, &context, &service_id, &input).await?;
    Ok(Json(DbmlRepositoryPreview {
        commit: source.snapshot.resolved_commit,
        validation: DbmlValidationResponse::parse(&source.content),
    }))
}

pub(super) fn check_dbml_commit(expected: Option<&str>, snapshot: &RepositorySnapshot) -> Result<(), ApiError> {
    match expected {
        Some(value) if value == snapshot.resolved_commit => Ok(()),
        Some(_) => Err(ApiError::DbmlSourceChanged),
        None => Err(ApiError::PreconditionRequired),
    }
}

pub(super) async fn load_dbml_source(
    state: &ApiState,
    context: &WorkspaceContext,
    service_id: &str,
    source: &CreateSpecificationSourceRequest,
) -> Result<DbmlRepositorySource, ApiError> {
    if source.ref_kind == SpecificationRefKind::Commit || source.path.contains("..") {
        return Err(ApiError::Core(CoreError::InvalidSpecificationCodeBinding));
    }
    specx_controller::validate_dbml_path(&source.path)
        .map_err(|_| ApiError::Core(CoreError::InvalidSpecificationCodeBinding))?;
    let (relation, url, credential) = {
        let mut inner = state.inner.lock().await;
        let core = load_core(&mut inner, context)?;
        let relation = core.service_repository(context, service_id).ok_or(ApiError::NotFound)?.clone();
        let repository = core.repository(context, &relation.repository_id).ok_or(ApiError::NotFound)?;
        let credential = repository_credential(&inner, context, &repository.provider)?;
        (relation, repository.canonical_url.clone(), credential)
    };
    let fetched = fetch_repository_snapshot(url, source.ref_kind, source.ref_name.clone(), credential).await?;
    let content = snapshot_dbml(&fetched, &source.path)?;
    let snapshot = persist_repository_snapshot(
        state,
        context,
        &relation.repository_id,
        &source.ref_name,
        &fetched,
        &Utc::now().to_rfc3339(),
    )
    .await?;
    Ok(DbmlRepositorySource { repository: relation, snapshot, content })
}

pub(super) fn snapshot_dbml(
    fetched: &specx_controller::RepositorySnapshotResult,
    path: &str,
) -> Result<String, ApiError> {
    let file = fetched.files.iter().find(|file| file.path == path).ok_or(ApiError::DbmlFileMissing)?;
    let raw = std::str::from_utf8(&file.content).map_err(|_| ApiError::Core(CoreError::InvalidDbml))?;
    Ok(specx_formats::normalize_line_endings(raw.strip_prefix('\u{feff}').unwrap_or(raw)))
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DbmlSyncAttemptResponse {
    started_at: String,
    finished_at: String,
    trigger: String,
    result: String,
    path: String,
    ref_kind: String,
    ref_name: String,
    repository_id: Option<Id>,
    resolved_commit: Option<String>,
}

impl From<DbmlSyncRecord> for DbmlSyncAttemptResponse {
    fn from(record: DbmlSyncRecord) -> Self {
        Self {
            started_at: record.started_at,
            finished_at: record.finished_at,
            trigger: record.trigger,
            result: record.result,
            path: record.path,
            ref_kind: record.ref_kind,
            ref_name: record.ref_name,
            repository_id: record.snapshot.as_ref().map(|snapshot| snapshot.repository_id.clone()),
            resolved_commit: record.snapshot.map(|snapshot| snapshot.resolved_commit),
        }
    }
}

pub(super) fn dbml_timestamp() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
}

pub(super) fn dbml_sync_response(
    store: &StoreBackend,
    context: &WorkspaceContext,
    specification: &Specification,
    binding: &SpecificationCodeBinding,
    changed: bool,
) -> Result<SpecificationSyncResponse, ApiError> {
    let records = store.dbml_sync_attempts(context, &specification.id, binding, false)?;
    let success = match records.iter().find_map(|record| record.snapshot.clone()) {
        Some(snapshot) => snapshot,
        None => store
            .dbml_sync_attempts(context, &specification.id, binding, true)?
            .into_iter()
            .find_map(|record| record.snapshot)
            .ok_or(ApiError::NotFound)?,
    };
    Ok(SpecificationSyncResponse {
        specification: specification.clone().into(),
        snapshot_id: success.id,
        manifest_hash: success.manifest_hash,
        resolved_commit: success.resolved_commit,
        content_hash: specification.content_hash.clone(),
        changed,
        synced_at: success.fetched_at,
        provider_version: success.provider_version,
        dbml_attempts: Some(records.into_iter().map(Into::into).collect()),
    })
}

pub(super) fn dbml_source_transition(
    context: &WorkspaceContext,
    expected: Option<SpecificationCodeBinding>,
    binding: SpecificationCodeBinding,
    snapshot: RepositorySnapshot,
    revision: Option<i64>,
    trigger: &str,
) -> Result<DbmlBindingTransition, ApiError> {
    let schedule = if binding.ref_kind == SpecificationRefKind::Branch {
        Some(repository_schedule(context, &snapshot.repository_id, binding.ref_kind, &binding.ref_name)?)
    } else {
        None
    };
    let now = dbml_timestamp();
    Ok(DbmlBindingTransition {
        expected,
        next: Some(binding.clone()),
        attempt: Some(DbmlSyncAttempt {
            binding,
            started_at: now.clone(),
            finished_at: now,
            trigger: trigger.to_owned(),
            result: if revision.is_some() { "updated" } else { "unchanged" }.into(),
            snapshot: Some(snapshot),
            revision,
        }),
        schedule,
    })
}

pub(super) async fn set_dbml_binding(
    state: &ApiState,
    context: &WorkspaceContext,
    headers: &HeaderMap,
    expected_specification: Specification,
    expected: Option<SpecificationCodeBinding>,
    input: SetSpecificationCodeBindingRequest,
) -> Result<Response, ApiError> {
    let source = CreateSpecificationSourceRequest {
        path: input.path,
        ref_kind: input.ref_kind,
        ref_name: input.ref_name,
        expected_commit: input.expected_commit,
    };
    let expected_specification_etag = SpecificationResponse::from(expected_specification.clone()).etag;
    if !if_match_satisfies(
        input.specification_etag.as_deref().ok_or(ApiError::PreconditionRequired)?,
        &expected_specification_etag,
    ) {
        return Err(ApiError::PreconditionFailed);
    }
    {
        let mut inner = state.inner.lock().await;
        let core = load_core(&mut inner, context)?;
        check_binding_etag(&core, context, headers, expected.as_ref())?;
    }
    let loaded = load_dbml_source(state, context, &expected_specification.service_id, &source).await?;
    check_dbml_commit(source.expected_commit.as_deref(), &loaded.snapshot)?;
    validate_specification_content(SpecificationKind::Dbml, &loaded.content)?;
    let mut inner = state.inner.lock().await;
    let mut core = load_core(&mut inner, context)?;
    if core.service_repository(context, &expected_specification.service_id) != Some(&loaded.repository) {
        return Err(ApiError::PreconditionFailed);
    }
    let now = dbml_timestamp();
    let binding = core.set_specification_code_binding(
        context,
        SpecificationCodeBinding {
            id: expected.as_ref().map_or_else(|| uuid::Uuid::new_v4().to_string(), |binding| binding.id.clone()),
            tenant_id: context.tenant_id.clone(),
            workspace_id: context.workspace_id.clone(),
            specification_id: expected_specification.id.clone(),
            service_repository_id: loaded.repository.id,
            path: source.path,
            ref_kind: source.ref_kind,
            ref_name: source.ref_name,
            created_at: expected.as_ref().map_or_else(|| now.clone(), |binding| binding.created_at.clone()),
            updated_at: now,
        },
    )?;
    let mut updated = core.update_managed_specification_content(context, &expected_specification.id, loaded.content)?;
    updated.updated_at = dbml_timestamp();
    let revision = (updated.content != expected_specification.content).then_some(expected_specification.version + 1);
    let transition = dbml_source_transition(context, expected, binding.clone(), loaded.snapshot, revision, "binding")?;
    let audit = audit_event(context, headers, "bind", "specification", &expected_specification.id);
    if !inner.store.update_specification_with_dbml_transition(
        context,
        &expected_specification,
        &updated,
        Some(&audit),
        None,
        Some(&transition),
    )? {
        return Err(ApiError::PreconditionFailed);
    }
    inner.seed_core = None;
    let response = specification_code_binding_response(&core, context, &binding)?;
    let etag = response.etag.clone();
    Ok(response_with_etag(response, etag))
}

fn check_binding_etag(
    core: &Core,
    context: &WorkspaceContext,
    headers: &HeaderMap,
    current: Option<&SpecificationCodeBinding>,
) -> Result<(), ApiError> {
    if let Some(binding) = current {
        let etag = specification_code_binding_response(core, context, binding)?.etag;
        if !headers
            .get_all(IF_MATCH)
            .iter()
            .any(|value| value.to_str().is_ok_and(|value| if_match_satisfies(value, &etag)))
        {
            return Err(if headers.contains_key(IF_MATCH) {
                ApiError::PreconditionFailed
            } else {
                ApiError::PreconditionRequired
            });
        }
    }
    Ok(())
}

pub(super) enum DbmlSyncOrigin<'a> {
    Background,
    Manual { headers: &'a HeaderMap, expected: Option<&'a Specification> },
}

pub(super) async fn apply_dbml_observation(
    state: &ApiState,
    context: &WorkspaceContext,
    binding: &SpecificationCodeBinding,
    observed: Result<(RepositorySnapshot, String), ApiError>,
    started_at: String,
    origin: DbmlSyncOrigin<'_>,
) -> Result<SpecificationSyncResponse, ApiError> {
    let (trigger, headers, expected) = match origin {
        DbmlSyncOrigin::Background => ("background", None, None),
        DbmlSyncOrigin::Manual { headers, expected } => ("manual", Some(headers), expected),
    };
    let observed = observed.and_then(|(snapshot, content)| {
        validate_specification_content(SpecificationKind::Dbml, &content)?;
        Ok((snapshot, content))
    });
    let mut inner = state.inner.lock().await;
    let mut core = load_core(&mut inner, context)?;
    let specification = core
        .list_specifications(context)
        .into_iter()
        .find(|item| item.id == binding.specification_id && item.kind == SpecificationKind::Dbml)
        .cloned()
        .ok_or(ApiError::NotFound)?;
    if core.specification_code_binding(context, &specification.id) != Some(binding)
        || expected.is_some_and(|expected| {
            SpecificationResponse::from(expected.clone()).etag
                != SpecificationResponse::from(specification.clone()).etag
        })
    {
        return Err(ApiError::PreconditionFailed);
    }
    let observed = observed.and_then(|(snapshot, content)| {
        if binding.ref_kind == SpecificationRefKind::Tag {
            let last = inner
                .store
                .dbml_sync_attempts(context, &specification.id, binding, true)?
                .into_iter()
                .find_map(|record| record.snapshot)
                .ok_or(ApiError::NotFound)?;
            if last.resolved_commit != snapshot.resolved_commit {
                return Err(ApiError::DbmlSourceChanged);
            }
        }
        Ok((snapshot, content))
    });
    let mut updated = specification.clone();
    let mut attempt = DbmlSyncAttempt {
        binding: binding.clone(),
        started_at,
        finished_at: dbml_timestamp(),
        trigger: trigger.into(),
        result: "unchanged".into(),
        snapshot: None,
        revision: None,
    };
    let mut audit = None;
    match observed.as_ref() {
        Ok((snapshot, content)) => {
            attempt.snapshot = Some(snapshot.clone());
            if content != &specification.content {
                updated = core.update_managed_specification_content(context, &specification.id, content.clone())?;
                updated.updated_at = attempt.finished_at.clone();
                attempt.revision = Some(specification.version + 1);
                attempt.result = "updated".into();
                let empty_headers = HeaderMap::new();
                audit = Some(audit_event(
                    context,
                    headers.unwrap_or(&empty_headers),
                    "sync",
                    "specification",
                    &specification.id,
                ));
            }
        }
        Err(error) => attempt.result = error.kind().body().code.to_owned(),
    }
    let changed = attempt.revision.is_some();
    let transition = DbmlBindingTransition {
        expected: Some(binding.clone()),
        next: Some(binding.clone()),
        attempt: Some(attempt),
        schedule: None,
    };
    if !inner.store.update_specification_with_dbml_transition(
        context,
        &specification,
        &updated,
        audit.as_ref(),
        None,
        Some(&transition),
    )? {
        return Err(ApiError::PreconditionFailed);
    }
    inner.seed_core = None;
    observed?;
    let core = load_core(&mut inner, context)?;
    let current = core
        .list_specifications(context)
        .into_iter()
        .find(|item| item.id == specification.id)
        .ok_or(ApiError::NotFound)?;
    dbml_sync_response(&inner.store, context, current, binding, changed)
}
