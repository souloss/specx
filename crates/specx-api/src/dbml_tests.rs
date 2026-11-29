//! DBML provider API coverage: creation, catalog round-trip, normalization,
//! and revision history for database-modeling specifications.

use super::*;
use axum::body::Body;
use axum::http::StatusCode;
use http_body_util::BodyExt;
use tower::ServiceExt;

fn headers(request: axum::http::request::Builder) -> axum::http::request::Builder {
    request
        .header("x-specx-tenant-id", "tenant-1")
        .header("x-specx-workspace-id", "default")
        .header("x-specx-actor-id", "actor-1")
}

const DBML_CONTENT: &str = "Project billing {\r\n  database_type: 'PostgreSQL'\r\n}\r\n\r\nTable invoices {\r\n  id integer [pk, increment]\r\n  total decimal(12, 2)\r\n}\r\n";

#[tokio::test]
async fn dbml_specifications_round_trip_and_normalize_line_endings() {
    let app = router(ApiState::new(Core::default(), SqliteStore::open_in_memory().unwrap()));

    let service = headers(axum::http::Request::post("/services"))
        .header("content-type", "application/json")
        .body(Body::from(r#"{"id":"svc-dbml","groupId":null,"name":"Billing","slug":"billing"}"#))
        .unwrap();
    assert_eq!(app.clone().oneshot(service).await.unwrap().status(), StatusCode::OK);

    let create = headers(axum::http::Request::post("/specifications"))
        .header("content-type", "application/json")
        .body(Body::from(
            serde_json::json!({
                "id": "dbml-spec",
                "serviceId": "svc-dbml",
                "title": "Billing schema",
                "kind": "dbml",
                "content": DBML_CONTENT
            })
            .to_string(),
        ))
        .unwrap();
    let response = app.clone().oneshot(create).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let specification: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(specification["kind"], "dbml");
    // CRLF input is normalized to LF for the plain-text DBML format.
    assert!(specification["content"].as_str().unwrap().contains("\n  id integer [pk, increment]\n"));
    assert!(!specification["content"].as_str().unwrap().contains('\r'));

    // The catalog lists the DBML specification with its kind preserved.
    let catalog = headers(axum::http::Request::get("/catalog")).body(Body::empty()).unwrap();
    let body = app.clone().oneshot(catalog).await.unwrap().into_body().collect().await.unwrap().to_bytes();
    let catalog: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let listed = catalog["specifications"].as_array().unwrap().iter().find(|item| item["id"] == "dbml-spec").unwrap();
    assert_eq!(listed["kind"], "dbml");

    // Updates keep the kind and append a revision.
    let update = headers(axum::http::Request::put("/specifications/dbml-spec"))
        .header("content-type", "application/json")
        .header("if-match", specification["etag"].as_str().unwrap())
        .body(Body::from(serde_json::json!({
            "title": "Billing schema v2",
            "content": "Project billing {\n  database_type: 'PostgreSQL'\n}\n\nTable invoices {\n  id integer [pk, increment]\n  total decimal(12, 2)\n  currency varchar(3)\n}\n"
        }).to_string()))
        .unwrap();
    let response = app.clone().oneshot(update).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);

    let revisions =
        headers(axum::http::Request::get("/specifications/dbml-spec/revisions")).body(Body::empty()).unwrap();
    let response = app.clone().oneshot(revisions).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let revisions: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(revisions["items"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn dbml_repository_paths_require_the_dbml_extension() {
    let app = router(ApiState::new(Core::default(), SqliteStore::open_in_memory().unwrap()));
    let service = headers(axum::http::Request::post("/services"))
        .header("content-type", "application/json")
        .body(Body::from(r#"{"id":"svc-dbml-paths","groupId":null,"name":"Paths","slug":"paths"}"#))
        .unwrap();
    assert_eq!(app.clone().oneshot(service).await.unwrap().status(), StatusCode::OK);

    for (path, expected) in [
        // A valid .dbml path passes path validation and proceeds to repository
        // resolution, which reports the missing linked repository as 404.
        ("docs/schema.dbml", StatusCode::NOT_FOUND),
        // A non-DBML extension is rejected by path validation before any
        // repository work happens.
        ("docs/schema.md", StatusCode::UNPROCESSABLE_ENTITY),
    ] {
        let create = headers(axum::http::Request::post("/specifications"))
            .header("content-type", "application/json")
            .body(Body::from(
                serde_json::json!({
                    "id": format!("spec-{path}").replace(['/', '.'], "-"),
                    "serviceId": "svc-dbml-paths",
                    "title": "Schema",
                    "kind": "dbml",
                    "content": "Table invoices {\n  id integer [pk]\n}\n",
                    "source": {"path": path, "refKind": "branch", "refName": "main"}
                })
                .to_string(),
            ))
            .unwrap();
        // Repository validation is off in tests, so path rules gate the request;
        // without a source the same body succeeds.
        let response = app.clone().oneshot(create).await.unwrap();
        assert_eq!(response.status(), expected, "path {path}");
    }
}
