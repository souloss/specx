use pest::{Parser, iterators::Pair};
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};

#[derive(pest_derive::Parser)]
#[grammar = "dbml/grammar.pest"]
struct DbmlParser;

pub const EMPTY_DBML: &str = "Project database {\n  database_type: 'PostgreSQL'\n}\n";
pub const MAX_DBML_BYTES: usize = 512 * 1024;
const MAX_ENTITIES: usize = 10_000;
const MAX_PARTIAL_DEPTH: usize = 32;

#[derive(Clone, Copy, Debug, Serialize)]
pub struct SourceRange {
    pub start: usize,
    pub end: usize,
}

impl From<pest::Span<'_>> for SourceRange {
    fn from(span: pest::Span<'_>) -> Self {
        Self { start: span.start(), end: span.end() }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub code: &'static str,
    pub line: usize,
    pub column: usize,
}

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub tables: Vec<Table>,
    pub enums: Vec<Enumeration>,
    pub relations: Vec<Relation>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Definition {
    pub name: String,
    pub range: SourceRange,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub name: String,
    pub name_range: SourceRange,
    pub data_type: String,
    pub data_type_range: SourceRange,
    pub settings: Option<SourceRange>,
    pub range: SourceRange,
    pub inherited: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Table {
    pub name: String,
    pub schema: String,
    pub name_range: SourceRange,
    pub range: SourceRange,
    pub body: SourceRange,
    pub columns: Vec<Column>,
    pub indexes: Vec<Definition>,
    pub index_block: Option<SourceRange>,
    pub checks: Vec<Definition>,
    pub check_block: Option<SourceRange>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Enumeration {
    pub name: String,
    pub schema: String,
    pub name_range: SourceRange,
    pub range: SourceRange,
    pub values: Vec<Definition>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub schema: String,
    pub table: String,
    pub columns: Vec<Definition>,
    pub name_range: SourceRange,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relation {
    pub from: Endpoint,
    pub to: Endpoint,
    pub operator: String,
    pub range: SourceRange,
    pub inline: bool,
    pub inherited: bool,
    pub settings: Option<SourceRange>,
    pub name: Option<Definition>,
}

#[derive(Clone)]
struct TableEntry {
    table: Table,
    alias: Option<String>,
    partials: Vec<Definition>,
    references: Vec<Relation>,
}

fn diagnostic(code: &'static str, source: &str, offset: usize) -> Diagnostic {
    let prefix = &source[..offset];
    Diagnostic {
        code,
        line: prefix.bytes().filter(|&byte| byte == b'\n').count() + 1,
        column: prefix.rsplit('\n').next().map_or(1, |line| line.chars().count() + 1),
    }
}

fn name(pair: &Pair<'_, Rule>) -> String {
    let text = pair.as_str();
    text.strip_prefix('"')
        .and_then(|text| text.strip_suffix('"'))
        .map_or_else(|| text.to_owned(), |text| text.replace("\\\"", "\"").replace("\\\\", "\\"))
}

fn split_name(pair: Pair<'_, Rule>) -> (String, String) {
    if pair.as_rule() == Rule::identifier {
        return ("public".into(), name(&pair));
    }
    let mut parts = pair.into_inner();
    let first = name(&parts.next().expect("qualified identifier"));
    parts.next().map_or_else(|| ("public".into(), first.clone()), |part| (first.clone(), name(&part)))
}

fn definition(pair: Pair<'_, Rule>) -> Definition {
    Definition { name: name(&pair), range: pair.as_span().into() }
}

fn endpoint(pair: Pair<'_, Rule>) -> Endpoint {
    let mut parts = pair.into_inner();
    let table = parts.next().expect("endpoint table");
    let name_range = table.as_span().into();
    let (schema, table) = split_name(table);
    let columns = parts.next().expect("endpoint columns").into_inner().map(definition).collect();
    Endpoint { schema, table, columns, name_range }
}

fn reference(pair: Pair<'_, Rule>) -> Relation {
    let range = pair.as_span().into();
    let mut items = pair.into_inner();
    let first = items.next().expect("reference body");
    let (name, body) = if first.as_rule() == Rule::identifier {
        (Some(definition(first)), items.next().expect("reference body"))
    } else {
        (None, first)
    };
    let mut parts = body.into_inner();
    let from = endpoint(parts.next().expect("reference source"));
    let operator = parts.next().expect("relationship operator").as_str().to_owned();
    let to = endpoint(parts.next().expect("reference destination"));
    Relation {
        from,
        to,
        operator,
        range,
        inline: false,
        inherited: false,
        settings: parts.next().map(|pair| pair.as_span().into()),
        name,
    }
}

fn source_definition(pair: Pair<'_, Rule>) -> Definition {
    Definition { name: pair.as_str().trim().to_owned(), range: pair.as_span().into() }
}

fn table_entry(pair: Pair<'_, Rule>) -> TableEntry {
    let range = pair.as_span().into();
    let mut parts = pair.into_inner();
    let ident = parts.next().expect("table name");
    let name_range = ident.as_span().into();
    let (schema, table_name) = split_name(ident);
    let mut alias = None;
    let mut body = None;
    for part in parts {
        match part.as_rule() {
            Rule::alias => alias = part.into_inner().next().map(|ident| name(&ident)),
            Rule::table_body => body = Some(part),
            _ => {}
        }
    }
    let body = body.expect("table body");
    let mut table = Table {
        name: table_name,
        schema,
        name_range,
        range,
        body: body.as_span().into(),
        columns: Vec::new(),
        indexes: Vec::new(),
        index_block: None,
        checks: Vec::new(),
        check_block: None,
    };
    let mut partials = Vec::new();
    let mut references = Vec::new();
    for item in body.into_inner() {
        match item.as_rule() {
            Rule::column => {
                let range = item.as_span().into();
                let mut fields = item.into_inner();
                let ident = fields.next().expect("column name");
                let column_name = definition(ident);
                let data_type = fields.next().expect("column type");
                let settings = fields.next();
                if let Some(settings) = settings.as_ref() {
                    for setting in settings.clone().into_inner().filter_map(|part| part.into_inner().next()) {
                        if setting.as_rule() != Rule::inline_ref {
                            continue;
                        }
                        let range = setting.as_span().into();
                        let mut parts = setting.into_inner();
                        let operator = parts.next().expect("inline reference operator").as_str().to_owned();
                        let to = endpoint(parts.next().expect("inline reference endpoint"));
                        let from = Endpoint {
                            schema: table.schema.clone(),
                            table: table.name.clone(),
                            columns: vec![column_name.clone()],
                            name_range: table.name_range,
                        };
                        references.push(Relation {
                            from,
                            to,
                            operator,
                            range,
                            inline: true,
                            inherited: false,
                            settings: None,
                            name: None,
                        });
                    }
                }
                table.columns.push(Column {
                    name: column_name.name,
                    name_range: column_name.range,
                    data_type: data_type.as_str().to_owned(),
                    data_type_range: data_type.as_span().into(),
                    settings: settings.map(|pair| pair.as_span().into()),
                    range,
                    inherited: false,
                });
            }
            Rule::indexes => {
                table.index_block = Some(item.as_span().into());
                table.indexes.extend(item.into_inner().map(source_definition));
            }
            Rule::checks => {
                table.check_block = Some(item.as_span().into());
                table.checks.extend(item.into_inner().map(source_definition));
            }
            Rule::inject => partials.push(definition(item.into_inner().next().expect("partial name"))),
            _ => {}
        }
    }
    TableEntry { table, alias, partials, references }
}

fn enumeration(pair: Pair<'_, Rule>) -> Enumeration {
    let range = pair.as_span().into();
    let mut parts = pair.into_inner();
    let ident = parts.next().expect("enum name");
    let name_range = ident.as_span().into();
    let (schema, enum_name) = split_name(ident);
    let values = parts
        .map(|value| {
            let range = value.as_span().into();
            let name = name(&value.into_inner().next().expect("enum value"));
            Definition { name, range }
        })
        .collect();
    Enumeration { name: enum_name, schema, name_range, range, values }
}

fn validate_table(entry: &TableEntry, source: &str) -> Result<(), Diagnostic> {
    let mut names = HashSet::new();
    for column in &entry.table.columns {
        if !names.insert(&column.name) {
            return Err(diagnostic("duplicate_column", source, column.name_range.start));
        }
    }
    Ok(())
}

fn expand_partials(
    entry: &TableEntry,
    partials: &BTreeMap<String, TableEntry>,
    source: &str,
    stack: &mut Vec<String>,
    budget: &mut usize,
) -> Result<(Vec<Column>, Vec<Relation>), Diagnostic> {
    let mut columns = Vec::new();
    let mut references = Vec::new();
    let mut positions = BTreeMap::new();
    for injection in &entry.partials {
        *budget = budget.checked_sub(1).ok_or_else(|| diagnostic("model_too_large", source, injection.range.start))?;
        let Some(target) = partials.get(&injection.name) else {
            return Err(diagnostic("unknown_partial", source, injection.range.start));
        };
        if stack.len() == MAX_PARTIAL_DEPTH || stack.contains(&injection.name) {
            return Err(diagnostic("invalid_partial", source, injection.range.start));
        }
        stack.push(injection.name.clone());
        let (mut inherited, inherited_refs) = expand_partials(target, partials, source, stack, budget)?;
        stack.pop();
        for column in &mut inherited {
            column.inherited = true;
        }
        for column in inherited {
            let next = columns.len();
            let position = *positions.entry(column.name.clone()).or_insert(next);
            if position == next {
                columns.push(column);
            } else {
                columns[position] = column;
            }
        }
        for mut relation in inherited_refs {
            relation.inherited = true;
            relation.from.schema.clone_from(&entry.table.schema);
            relation.from.table.clone_from(&entry.table.name);
            relation.from.name_range = entry.table.name_range;
            references.push(relation);
        }
        if references.len() > MAX_ENTITIES || columns.len() > MAX_ENTITIES {
            return Err(diagnostic("model_too_large", source, injection.range.start));
        }
    }
    for column in &entry.table.columns {
        if let Some(&position) = positions.get(&column.name) {
            columns[position] = column.clone();
        } else {
            columns.push(column.clone());
        }
    }
    let winning_columns: BTreeMap<_, _> =
        columns.iter().map(|column| (&column.name, column.name_range.start)).collect();
    references.retain(|relation| {
        let column = &relation.from.columns[0];
        winning_columns.get(&column.name) == Some(&column.range.start)
    });
    references.extend(entry.references.iter().cloned());
    Ok((columns, references))
}

pub fn parse(source: &str) -> Result<Model, Diagnostic> {
    if source.len() > MAX_DBML_BYTES {
        return Err(diagnostic("document_too_large", source, 0));
    }
    let source_without_bom = source.trim_start_matches('\u{feff}');
    if source_without_bom.len() != source.len() {
        return Err(diagnostic("syntax", source, 0));
    }
    let document = DbmlParser::parse(Rule::document, source)
        .map_err(|error| {
            let (line, column) = match error.line_col {
                pest::error::LineColLocation::Pos(position) | pest::error::LineColLocation::Span(position, _) => {
                    position
                }
            };
            Diagnostic { code: "syntax", line, column }
        })?
        .next()
        .expect("DBML document");
    let mut model = Model::default();
    let mut tables = Vec::new();
    let mut partials = BTreeMap::new();
    let mut declarations = HashSet::new();
    let mut aliases = BTreeMap::new();
    let mut project_seen = false;
    let mut entities = 0;
    for pair in document.into_inner() {
        entities += 1;
        if entities > MAX_ENTITIES {
            return Err(diagnostic("model_too_large", source, pair.as_span().start()));
        }
        match pair.as_rule() {
            Rule::project => {
                if project_seen {
                    return Err(diagnostic("duplicate_project", source, pair.as_span().start()));
                }
                project_seen = true;
            }
            Rule::table | Rule::table_partial => {
                let is_partial = pair.as_rule() == Rule::table_partial;
                let entry = table_entry(pair);
                validate_table(&entry, source)?;
                let table = &entry.table;
                entities += table.columns.len() + table.indexes.len() + table.checks.len();
                if entities > MAX_ENTITIES {
                    return Err(diagnostic("model_too_large", source, table.range.start));
                }
                if is_partial {
                    let range_start = table.range.start;
                    if partials.insert(table.name.clone(), entry).is_some() {
                        return Err(diagnostic("duplicate_object", source, range_start));
                    }
                    continue;
                }
                let identity = (table.schema.clone(), table.name.clone());
                if !declarations.insert(identity.clone()) {
                    return Err(diagnostic("duplicate_object", source, table.range.start));
                }
                if let Some(alias) = &entry.alias
                    && aliases.insert(alias.clone(), identity).is_some()
                {
                    return Err(diagnostic("duplicate_object", source, table.range.start));
                }
                tables.push(entry);
            }
            Rule::enumeration => {
                let item = enumeration(pair);
                if !declarations.insert((item.schema.clone(), item.name.clone())) {
                    return Err(diagnostic("duplicate_object", source, item.range.start));
                }
                let mut names = HashSet::new();
                for value in &item.values {
                    if !names.insert(&value.name) {
                        return Err(diagnostic("duplicate_value", source, value.range.start));
                    }
                }
                entities += item.values.len();
                model.enums.push(item);
            }
            Rule::reference => model.relations.push(reference(pair)),
            _ => {}
        }
    }
    if source.trim().is_empty() {
        return Err(diagnostic("syntax", source, 0));
    }
    let mut expansion_budget = MAX_ENTITIES;
    for entry in partials.values() {
        expand_partials(entry, &partials, source, &mut Vec::new(), &mut expansion_budget)?;
    }
    for mut entry in tables {
        let (columns, relationships) =
            expand_partials(&entry, &partials, source, &mut Vec::new(), &mut expansion_budget)?;
        entities += columns.len() + relationships.len();
        if entities > MAX_ENTITIES {
            return Err(diagnostic("model_too_large", source, entry.table.range.start));
        }
        entry.table.columns = columns;
        model.tables.push(entry.table);
        model.relations.extend(relationships);
    }
    let columns_by_table: BTreeMap<_, HashSet<_>> = model
        .tables
        .iter()
        .map(|table| {
            (
                (table.schema.as_str(), table.name.as_str()),
                table.columns.iter().map(|column| column.name.as_str()).collect(),
            )
        })
        .collect();
    for item in &mut model.relations {
        for endpoint in [&mut item.from, &mut item.to] {
            let direct = (endpoint.schema.as_str(), endpoint.table.as_str());
            if endpoint.schema == "public"
                && !columns_by_table.contains_key(&direct)
                && let Some((schema, table)) = aliases.get(&endpoint.table)
            {
                endpoint.schema.clone_from(schema);
                endpoint.table.clone_from(table);
            }
            let Some(columns) = columns_by_table.get(&(endpoint.schema.as_str(), endpoint.table.as_str())) else {
                return Err(diagnostic("unknown_table", source, endpoint.name_range.start));
            };
            for column in &endpoint.columns {
                if !columns.contains(column.name.as_str()) {
                    return Err(diagnostic("unknown_column", source, column.range.start));
                }
            }
        }
        if item.from.columns.len() != item.to.columns.len() {
            return Err(diagnostic("invalid_relation", source, item.range.start));
        }
    }
    Ok(model)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dbml_spans_cross_schema_composite_references_and_partials() {
        let source = r#"
Project commerce {
  database_type: 'PostgreSQL'
}
TablePartial tracked {
  created_at timestamp [default: `now()`]
}
Enum commerce.state {
  pending
  "in transit" [note: 'On its way']
}
Table commerce."订单" as orders {
  ~tracked
  id bigint
  customer_id bigint
  status commerce.state
  indexes { (customer_id [asc], created_at [desc]) }
  checks { `customer_id > 0` [name: 'positive'] }
}
Table core.customers {
  id bigint
  ext bigint
  records {
    1, 10
    2, 11
  }
}
Ref buyer: orders.(customer_id, id) > core.customers.(id, ext) [delete: set null]
"#;
        let model = parse(source).unwrap();
        let table = &model.tables[0];
        assert_eq!((&*table.schema, &*table.name), ("commerce", "订单"));
        assert_eq!(&source[table.name_range.start..table.name_range.end], "commerce.\"订单\"");
        assert!(table.columns.iter().any(|column| column.name == "created_at" && column.inherited));
        assert_eq!(table.checks.len(), 1);
        assert_eq!(table.indexes.len(), 1);
        assert_eq!(model.enums[0].values[1].name, "in transit");
        let reference = &model.relations[0];
        assert_eq!((&*reference.from.schema, &*reference.from.table), ("commerce", "订单"));
        assert_eq!(reference.to.columns.len(), 2);
    }

    #[test]
    fn rejects_writes_with_unresolved_references_and_parse_errors() {
        let source = "Table a { id bigint }\nRef: a.id > missing.id\n";
        let error = parse(source).unwrap_err();
        assert_eq!((error.code, error.line), ("unknown_table", 2));
        assert_eq!(parse("Table a { id bigint").unwrap_err().code, "syntax");
        assert!(parse(EMPTY_DBML).unwrap().tables.is_empty());
    }
}
