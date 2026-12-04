import type { PoolClient } from "pg";
import { identityLifecycle } from "./authority.js";
import { activatedIdentityRoomGuard, legacyIdentityRoomGuard } from "./protocol-guard.js";

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

const guards = [
  { table: "room_identities_v2", name: "vrata_identity_v2_immutable", body: `BEGIN
    IF ROW(NEW.tenant_id, NEW.room_id, NEW.identity_id, NEW.participant_id, NEW.base_role, NEW.provenance, NEW.created_at)
      IS DISTINCT FROM ROW(OLD.tenant_id, OLD.room_id, OLD.identity_id, OLD.participant_id, OLD.base_role, OLD.provenance, OLD.created_at)
      OR NEW.auth_epoch < OLD.auth_epoch OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
    THEN RAISE EXCEPTION 'immutable_room_identity' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` },
  { table: "room_identity_recoveries_v2", name: "vrata_identity_recovery_v2_immutable", body: `BEGIN
    IF (to_jsonb(NEW) - 'consumed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'consumed_at')
      OR (OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at)
    THEN RAISE EXCEPTION 'immutable_identity_recovery' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` },
  { table: "room_identity_authority_v2", name: "vrata_identity_authority_v2_monotonic", body: `BEGIN
    IF ROW(NEW.tenant_id, NEW.room_id) IS DISTINCT FROM ROW(OLD.tenant_id, OLD.room_id)
      OR NEW.revision < OLD.revision
      OR (ROW(NEW.host_identity_id, NEW.owner_identity_id, NEW.presenter_identity_id)
        IS DISTINCT FROM ROW(OLD.host_identity_id, OLD.owner_identity_id, OLD.presenter_identity_id) AND NEW.revision <= OLD.revision)
    THEN RAISE EXCEPTION 'nonmonotonic_identity_authority' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` },
  { table: "room_identity_authority_v2", name: "vrata_identity_lifecycle_v2_monotonic", body: `BEGIN
    IF (NEW.lifecycle IS DISTINCT FROM OLD.lifecycle AND NEW.revision <= OLD.revision)
      OR (OLD.lifecycle->>'endedAt' IS NOT NULL AND NEW.lifecycle->'endedAt' IS DISTINCT FROM OLD.lifecycle->'endedAt')
      OR NOT coalesce((NEW.lifecycle->'removedParticipants') @> (OLD.lifecycle->'removedParticipants'), false)
    THEN RAISE EXCEPTION 'nonmonotonic_identity_lifecycle' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` },
  { table: "rooms", name: "vrata_identity_v2_room_boundary", body: legacyIdentityRoomGuard },
  { table: "rooms", name: "vrata_identity_protocol_room_boundary", body: `DECLARE minimum_protocol integer;
  BEGIN
    IF ROW(NEW.tenant_id, NEW.room_type, NEW.owner_participant_id, NEW.session_control)
      IS DISTINCT FROM ROW(OLD.tenant_id, OLD.room_type, OLD.owner_participant_id, OLD.session_control) THEN
      EXECUTE format('select minimum_protocol from %I.room_identity_protocol_policy where singleton=true for share', TG_TABLE_SCHEMA)
        INTO minimum_protocol;
      IF minimum_protocol IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'room_identity_lifecycle_requires_v2' USING ERRCODE = '23514'; END IF;
    END IF;
    RETURN NEW;
  END;` },
  { table: "room_identity_protocol_policy", name: "vrata_identity_protocol_monotonic", body: `BEGIN
    IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'identity_protocol_downgrade_forbidden' USING ERRCODE = '23514'; END IF;
    IF NEW.singleton IS DISTINCT FROM OLD.singleton OR NEW.minimum_protocol < OLD.minimum_protocol
    THEN RAISE EXCEPTION 'identity_protocol_downgrade_forbidden' USING ERRCODE = '23514'; END IF;
    IF NEW.minimum_protocol >= 2 AND NOT EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname=TG_TABLE_SCHEMA AND p.proname='vrata_identity_v2_room_boundary' AND p.pronargs=0
        AND p.prosrc=${literal(activatedIdentityRoomGuard)}
    ) THEN RAISE EXCEPTION 'identity_protocol_boundary_not_installed' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` },
  { table: "room_identity_protocol_policy", name: "vrata_identity_protocol_no_truncate", body: `BEGIN
    RAISE EXCEPTION 'identity_protocol_downgrade_forbidden' USING ERRCODE = '23514';
  END;` },
  { table: "room_identity_protocol_policy", name: "vrata_identity_protocol_namespace_immutable", body: `BEGIN
    IF OLD.media_namespace IS NOT NULL AND NEW.media_namespace IS DISTINCT FROM OLD.media_namespace
    THEN RAISE EXCEPTION 'identity_protocol_namespace_immutable' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` },
  // The activation namespace stays immutable (above); a rotation writes the effective one beside it. One rotation
  // appends the replaced namespace to the history (never reused) and may append namespaces to the retired list;
  // nothing is ever removed from either list.
  { table: "room_identity_protocol_policy", name: "vrata_identity_media_namespace_rotation", body: `BEGIN
    IF ROW(NEW.rotated_media_namespace, NEW.retired_media_namespaces, NEW.previous_media_namespaces)
      IS NOT DISTINCT FROM ROW(OLD.rotated_media_namespace, OLD.retired_media_namespaces, OLD.previous_media_namespaces) THEN RETURN NEW; END IF;
    IF OLD.minimum_protocol < 2 OR OLD.media_namespace IS NULL OR NEW.media_namespace IS DISTINCT FROM OLD.media_namespace
      OR NEW.rotated_media_namespace IS NULL OR NEW.rotated_media_namespace !~ '^[a-f0-9]{32}$'
      OR NEW.previous_media_namespaces IS DISTINCT FROM
        array_append(OLD.previous_media_namespaces, coalesce(OLD.rotated_media_namespace, OLD.media_namespace))
      OR NEW.rotated_media_namespace = ANY(NEW.previous_media_namespaces)
      OR NEW.retired_media_namespaces IS NULL OR NEW.rotated_media_namespace = ANY(NEW.retired_media_namespaces)
      OR NEW.retired_media_namespaces[1:cardinality(OLD.retired_media_namespaces)] IS DISTINCT FROM OLD.retired_media_namespaces
      OR EXISTS (SELECT 1 FROM unnest(NEW.retired_media_namespaces) AS r(value) WHERE r.value IS NULL OR r.value !~ '^[a-f0-9]{32}$')
      OR cardinality(NEW.retired_media_namespaces) <> (SELECT count(DISTINCT r.value) FROM unnest(NEW.retired_media_namespaces) AS r(value))
    THEN RAISE EXCEPTION 'identity_media_namespace_rotation_invalid' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` },
  { table: "room_identity_protocol_policy", name: "vrata_identity_media_codec_monotonic", body: `BEGIN
    IF NEW.media_codec < OLD.media_codec THEN RAISE EXCEPTION 'media_codec_downgrade_forbidden' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` },
  { table: "rooms", name: "vrata_room_media_incarnation_immutable", body: `BEGIN
    IF NEW.media_incarnation IS DISTINCT FROM OLD.media_incarnation
    THEN RAISE EXCEPTION 'immutable_room_media_incarnation' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` },
  { table: "room_invites", name: "vrata_identity_invite_v2_immutable", body: `BEGIN
    IF ROW(NEW.invite_id, NEW.room_id, NEW.token_hash, NEW.role, NEW.waiting_room_enabled, NEW.protocol_version, NEW.created_at, NEW.created_by)
      IS DISTINCT FROM ROW(OLD.invite_id, OLD.room_id, OLD.token_hash, OLD.role, OLD.waiting_room_enabled, OLD.protocol_version, OLD.created_at, OLD.created_by)
    THEN RAISE EXCEPTION 'immutable_room_invite' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` },
  { table: "room_identity_pending_v2", name: "vrata_identity_pending_v2_immutable", body: `BEGIN
    IF (to_jsonb(NEW) - 'activated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'activated_at')
      OR (OLD.activated_at IS NOT NULL AND NEW.activated_at IS DISTINCT FROM OLD.activated_at)
    THEN RAISE EXCEPTION 'immutable_identity_pending' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END;` }
].map(guard => {
  const protectDelete = guard.table === "room_identities_v2" || guard.table === "room_identity_authority_v2" || guard.table === "room_identity_pending_v2";
  const noTruncate = guard.name === "vrata_identity_protocol_no_truncate";
  const withDelete = protectDelete || guard.name === "vrata_identity_protocol_monotonic";
  return { ...guard, events: noTruncate ? "truncate" : withDelete ? "delete or update" : "update", triggerType: noTruncate ? 34 : withDelete ? 27 : 19,
    body: protectDelete ? `DECLARE parent_exists boolean;
    BEGIN
      IF TG_OP = 'DELETE' THEN
        EXECUTE format('select exists(select 1 from %I.rooms where tenant_id=$1 and room_id=$2)', TG_TABLE_SCHEMA)
          INTO parent_exists USING OLD.tenant_id, OLD.room_id;
        ${guard.table === "room_identity_pending_v2"
    ? "IF parent_exists AND OLD.activated_at IS NULL AND OLD.expires_at > now() THEN RAISE EXCEPTION 'identity_namespace_requires_room_delete' USING ERRCODE = '23514'; END IF;"
    : "IF parent_exists THEN RAISE EXCEPTION 'identity_namespace_requires_room_delete' USING ERRCODE = '23514'; END IF;"}
        RETURN OLD;
      END IF;
      ${guard.body}
    END;` : guard.body };
});

const roomForeignKey = "FOREIGN KEY (tenant_id, room_id) REFERENCES rooms(tenant_id, room_id) ON DELETE CASCADE";
const identityForeignKey = (column: string) => `FOREIGN KEY (tenant_id, room_id, ${column}) REFERENCES room_identities_v2(tenant_id, room_id, identity_id) DEFERRABLE INITIALLY DEFERRED`;
// PostgreSQL 16 canonical definitions. Do not silently accept weaker constraints
// left by a partial/older schema merely because CREATE IF NOT EXISTS succeeded.
const constraints = [
  ["room_invites", "invite_v2_protocol", "CHECK ((protocol_version = ANY (ARRAY[1, 2])))"],
  ["room_invites", "invite_v2_room_id", "UNIQUE (room_id, invite_id)"],
  ["room_waiting_requests", "waiting_v2_room_request", "UNIQUE (room_id, request_id)"],
  ["room_identity_protocol_policy", "identity_protocol_pk", "PRIMARY KEY (singleton)"],
  ["room_identity_protocol_policy", "identity_protocol_singleton", "CHECK (singleton)"],
  ["room_identity_protocol_policy", "identity_protocol_minimum", "CHECK ((minimum_protocol >= 1))"],
  ["room_identity_protocol_policy", "identity_protocol_media_codec", "CHECK (((media_codec = ANY (ARRAY[2, 3])) AND ((media_codec = 2) OR (minimum_protocol >= 2))))"],
  ["rooms", "rooms_media_incarnation", "CHECK ((media_incarnation ~ '^[a-f0-9]{32}$'::text))"],
  ["room_identity_protocol_policy", "identity_protocol_namespace", "CHECK ((((minimum_protocol = 1) AND (media_namespace IS NULL)) OR ((minimum_protocol >= 2) AND (media_namespace ~ '^[a-f0-9]{32}$'::text))))"],
  ["room_identity_admission_buckets_v2", "identity_admission_bucket_pk", "PRIMARY KEY (origin_hash, kind, window_ms, window_start_ms)"],
  ["room_identity_admission_buckets_v2", "identity_admission_bucket_hash", "CHECK ((origin_hash ~ '^[a-f0-9]{64}$'::text))"],
  ["room_identity_admission_buckets_v2", "identity_admission_bucket_kind", "CHECK ((kind = ANY (ARRAY['room'::text, 'personal'::text])))"],
  ["room_identity_admission_buckets_v2", "identity_admission_bucket_attempts", "CHECK ((attempts > 0))"],
  ["room_identities_v2", "identity_v2_pk", "PRIMARY KEY (tenant_id, room_id, identity_id)"],
  ["room_identities_v2", "identity_v2_participant", "UNIQUE (tenant_id, room_id, participant_id)"],
  ["room_identities_v2", "identity_v2_room", roomForeignKey],
  ["room_identities_v2", "identity_v2_name", "CHECK ((char_length(display_name) <= 80))"],
  ["room_identities_v2", "identity_v2_role", "CHECK ((base_role = ANY (ARRAY['guest'::text, 'member'::text])))"],
  ["room_identities_v2", "identity_v2_provenance", "CHECK ((jsonb_typeof(provenance) = 'object'::text))"],
  ["room_identities_v2", "identity_v2_epoch", "CHECK ((auth_epoch >= 1))"],
  ["room_identity_authority_v2", "authority_v2_pk", "PRIMARY KEY (tenant_id, room_id)"],
  ["room_identity_authority_v2", "authority_v2_room", roomForeignKey],
  ["room_identity_authority_v2", "authority_v2_revision", "CHECK ((revision >= 0))"],
  ["room_identity_authority_v2", "authority_v2_lifecycle", "CHECK ((jsonb_typeof(lifecycle) = 'object'::text))"],
  ...["host", "owner", "presenter"].map(slot => ["room_identity_authority_v2", `authority_v2_${slot}`, identityForeignKey(`${slot}_identity_id`)]),
  ["room_administrator_assignments_v2", "room_administrator_pk", "PRIMARY KEY (tenant_id, room_id, assignment_id)"],
  ["room_administrator_assignments_v2", "room_administrator_identity", "FOREIGN KEY (tenant_id, room_id, identity_id) REFERENCES room_identities_v2(tenant_id, room_id, identity_id) ON DELETE CASCADE"],
  ["room_administrator_assignments_v2", "room_administrator_revision_positive", "CHECK ((revision > 0))"],
  ["room_administrator_assignments_v2", "room_administrator_revision_unique", "UNIQUE (tenant_id, room_id, revision)"],
  ["room_identity_recoveries_v2", "recovery_v2_pk", "PRIMARY KEY (tenant_id, room_id, recovery_id)"],
  ["room_identity_recoveries_v2", "recovery_v2_room", roomForeignKey],
  ["room_identity_recoveries_v2", "recovery_v2_target", identityForeignKey("target_identity_id")],
  ["room_identity_recoveries_v2", "recovery_v2_role", "CHECK ((target_role = ANY (ARRAY['host'::text, 'owner'::text])))"],
  ["room_identity_recoveries_v2", "recovery_v2_epoch", "CHECK ((expected_auth_epoch >= 1))"],
  ["room_identity_recoveries_v2", "recovery_v2_revision", "CHECK ((expected_authority_revision >= 0))"],
  ["room_identity_recoveries_v2", "recovery_v2_hash", "CHECK ((secret_hash ~ '^[a-f0-9]{64}$'::text))"],
  ["room_identity_recoveries_v2", "recovery_v2_lifetime", "CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:15:00'::interval))))"],
  ["room_identity_recoveries_v2", "recovery_v2_target_epoch", "CHECK (((target_identity_id IS NULL) = (expected_auth_epoch IS NULL)))"],
  ["room_identity_pending_v2", "pending_v2_pk", "PRIMARY KEY (tenant_id, room_id, pending_id)"],
  ["room_identity_pending_v2", "pending_v2_participant", "UNIQUE (tenant_id, room_id, participant_id)"],
  ["room_identity_pending_v2", "pending_v2_request_unique", "UNIQUE (tenant_id, room_id, request_id)"],
  ["room_identity_pending_v2", "pending_v2_room", roomForeignKey],
  ["room_identity_pending_v2", "pending_v2_invite", "FOREIGN KEY (room_id, invite_id) REFERENCES room_invites(room_id, invite_id) ON DELETE CASCADE"],
  ["room_identity_pending_v2", "pending_v2_request", "FOREIGN KEY (room_id, request_id) REFERENCES room_waiting_requests(room_id, request_id) ON DELETE CASCADE"],
  ["room_identity_pending_v2", "pending_v2_hash", "CHECK ((secret_hash ~ '^[a-f0-9]{64}$'::text))"],
  ["room_identity_pending_v2", "pending_v2_lifetime", "CHECK (((expires_at > created_at) AND (expires_at <= (created_at + '00:15:00'::interval))))"]
];

const columns = [
  ...["tenant_id", "room_id", "pending_id", "invite_id", "request_id", "participant_id", "display_name", "secret_hash"].map(name => ["room_identity_pending_v2", name, "text", true]),
  ...["created_at", "expires_at"].map(name => ["room_identity_pending_v2", name, "timestamp with time zone", true]),
  ["room_identity_pending_v2", "activated_at", "timestamp with time zone", false],
  ["room_invites", "protocol_version", "integer", true],
  ["room_identity_protocol_policy", "singleton", "boolean", true],
  ["room_identity_protocol_policy", "minimum_protocol", "integer", true],
  ["room_identity_protocol_policy", "media_namespace", "text", false],
  ["room_identity_protocol_policy", "media_codec", "integer", true],
  ["room_identity_protocol_policy", "rotated_media_namespace", "text", false],
  ["room_identity_protocol_policy", "retired_media_namespaces", "text[]", true],
  ["room_identity_protocol_policy", "previous_media_namespaces", "text[]", true],
  ["rooms", "media_incarnation", "text", true],
  ["room_identity_admission_buckets_v2", "origin_hash", "text", true],
  ["room_identity_admission_buckets_v2", "kind", "text", true],
  ["room_identity_admission_buckets_v2", "window_ms", "integer", true],
  ["room_identity_admission_buckets_v2", "window_start_ms", "bigint", true],
  ["room_identity_admission_buckets_v2", "attempts", "integer", true],
  ...["tenant_id", "room_id", "identity_id", "participant_id", "display_name", "base_role"].map(name => ["room_identities_v2", name, "text", true]),
  ["room_identities_v2", "provenance", "jsonb", true], ["room_identities_v2", "auth_epoch", "integer", true],
  ["room_identities_v2", "created_at", "timestamp with time zone", true], ["room_identities_v2", "revoked_at", "timestamp with time zone", false],
  ...["tenant_id", "room_id"].map(name => ["room_identity_authority_v2", name, "text", true]),
  ...["host_identity_id", "owner_identity_id", "presenter_identity_id"].map(name => ["room_identity_authority_v2", name, "text", false]),
  ["room_identity_authority_v2", "revision", "integer", true],
  ["room_identity_authority_v2", "lifecycle", "jsonb", true],
  ...["tenant_id", "room_id", "identity_id"].map(name => ["room_administrator_assignments_v2", name, "text", true]),
  ["room_administrator_assignments_v2", "assignment_id", "uuid", true],
  ["room_administrator_assignments_v2", "assigned_at", "timestamp with time zone", true],
  ["room_administrator_assignments_v2", "revoked_at", "timestamp with time zone", false],
  ["room_administrator_assignments_v2", "revision", "integer", true],
  ...["tenant_id", "room_id", "recovery_id", "target_participant_id", "target_role", "secret_hash", "issued_by"].map(name => ["room_identity_recoveries_v2", name, "text", true]),
  ["room_identity_recoveries_v2", "target_identity_id", "text", false],
  ["room_identity_recoveries_v2", "expected_auth_epoch", "integer", false],
  ["room_identity_recoveries_v2", "expected_authority_revision", "integer", true],
  ...["created_at", "expires_at"].map(name => ["room_identity_recoveries_v2", name, "timestamp with time zone", true]),
  ["room_identity_recoveries_v2", "consumed_at", "timestamp with time zone", false]
];

export async function installRoomIdentitySchema(client: PoolClient): Promise<void> {
  await client.query(`
    alter table room_invites add column if not exists protocol_version integer not null default 1;
    do $invite$
    begin
      if not exists (select 1 from pg_constraint where conrelid='room_invites'::regclass and conname='invite_v2_protocol') then
        alter table room_invites add constraint invite_v2_protocol check (protocol_version in (1,2));
      end if;
      if not exists (select 1 from pg_constraint where conrelid='room_invites'::regclass and conname='invite_v2_room_id') then
        alter table room_invites add constraint invite_v2_room_id unique (room_id, invite_id);
      end if;
      if not exists (select 1 from pg_constraint where conrelid='room_waiting_requests'::regclass and conname='waiting_v2_room_request') then
        alter table room_waiting_requests add constraint waiting_v2_room_request unique (room_id, request_id);
      end if;
    end; $invite$;
    do $policy$
    begin
      if to_regclass(format('%I.room_identity_protocol_policy', current_schema())) is null then
        create table room_identity_protocol_policy (
          singleton boolean not null constraint identity_protocol_pk primary key constraint identity_protocol_singleton check (singleton),
          minimum_protocol integer not null constraint identity_protocol_minimum check (minimum_protocol >= 1)
        );
        insert into room_identity_protocol_policy values (true, 1);
      end if;
      if not exists (select 1 from room_identity_protocol_policy where singleton=true) then
        raise exception 'identity_protocol_policy_missing';
      end if;
    end; $policy$;
    alter table room_identity_protocol_policy add column if not exists media_namespace text;
    create table if not exists room_identity_admission_buckets_v2 (
      origin_hash text not null constraint identity_admission_bucket_hash check (origin_hash ~ '^[a-f0-9]{64}$'),
      kind text not null constraint identity_admission_bucket_kind check (kind in ('room','personal')),
      window_ms integer not null, window_start_ms bigint not null,
      attempts integer not null constraint identity_admission_bucket_attempts check (attempts > 0),
      constraint identity_admission_bucket_pk primary key (origin_hash,kind,window_ms,window_start_ms)
    );
    create index if not exists identity_admission_bucket_window_idx on room_identity_admission_buckets_v2(window_start_ms);
    do $namespace$
    begin
      if not exists (select 1 from pg_constraint where conrelid='room_identity_protocol_policy'::regclass and conname='identity_protocol_namespace') then
        alter table room_identity_protocol_policy add constraint identity_protocol_namespace
          check ((minimum_protocol=1 and media_namespace is null) or (minimum_protocol>=2 and media_namespace ~ '^[a-f0-9]{32}$'));
      end if;
    end; $namespace$;
    -- Media lineage: the policy's monotonic media codec and a durable per-room generation.
    -- A recreated room row receives a fresh incarnation; ordinary updates never change it.
    alter table room_identity_protocol_policy add column if not exists media_codec integer not null default 2;
    alter table rooms add column if not exists media_incarnation text not null default replace(gen_random_uuid()::text, '-', '');
    -- Namespace rotation: the effective media namespace is coalesce(rotated_media_namespace, media_namespace).
    alter table room_identity_protocol_policy add column if not exists rotated_media_namespace text;
    alter table room_identity_protocol_policy add column if not exists retired_media_namespaces text[] not null default '{}';
    alter table room_identity_protocol_policy add column if not exists previous_media_namespaces text[] not null default '{}';
    do $media$
    begin
      if not exists (select 1 from pg_constraint where conrelid='room_identity_protocol_policy'::regclass and conname='identity_protocol_media_codec') then
        alter table room_identity_protocol_policy add constraint identity_protocol_media_codec
          check (media_codec in (2,3) and (media_codec = 2 or minimum_protocol >= 2));
      end if;
      if not exists (select 1 from pg_constraint where conrelid='rooms'::regclass and conname='rooms_media_incarnation') then
        alter table rooms add constraint rooms_media_incarnation check (media_incarnation ~ '^[a-f0-9]{32}$');
      end if;
    end; $media$;
    create unique index if not exists rooms_identity_scope_idx on rooms (tenant_id, room_id);
    create table if not exists room_identities_v2 (
      tenant_id text not null, room_id text not null, identity_id text not null,
      participant_id text not null, display_name text not null constraint identity_v2_name check (char_length(display_name) <= 80),
      base_role text not null constraint identity_v2_role check (base_role in ('guest', 'member')),
      provenance jsonb not null constraint identity_v2_provenance check (jsonb_typeof(provenance) = 'object'),
      auth_epoch integer not null constraint identity_v2_epoch check (auth_epoch >= 1),
      created_at timestamptz not null, revoked_at timestamptz,
      constraint identity_v2_pk primary key (tenant_id, room_id, identity_id),
      constraint identity_v2_participant unique (tenant_id, room_id, participant_id),
      constraint identity_v2_room foreign key (tenant_id, room_id) references rooms(tenant_id, room_id) on delete cascade
    );
    create table if not exists room_identity_authority_v2 (
      tenant_id text not null, room_id text not null, revision integer not null constraint authority_v2_revision check (revision >= 0),
      host_identity_id text, owner_identity_id text, presenter_identity_id text,
      constraint authority_v2_pk primary key (tenant_id, room_id),
      constraint authority_v2_room foreign key (tenant_id, room_id) references rooms(tenant_id, room_id) on delete cascade,
      constraint authority_v2_host foreign key (tenant_id, room_id, host_identity_id) references room_identities_v2(tenant_id, room_id, identity_id) deferrable initially deferred,
      constraint authority_v2_owner foreign key (tenant_id, room_id, owner_identity_id) references room_identities_v2(tenant_id, room_id, identity_id) deferrable initially deferred,
      constraint authority_v2_presenter foreign key (tenant_id, room_id, presenter_identity_id) references room_identities_v2(tenant_id, room_id, identity_id) deferrable initially deferred
    );
    create table if not exists room_administrator_assignments_v2 (
      tenant_id text not null, room_id text not null, identity_id text not null,
      assignment_id uuid not null, assigned_at timestamptz not null, revoked_at timestamptz,
      revision integer not null constraint room_administrator_revision_positive check (revision > 0),
      constraint room_administrator_pk primary key (tenant_id, room_id, assignment_id),
      constraint room_administrator_identity foreign key (tenant_id, room_id, identity_id)
        references room_identities_v2(tenant_id, room_id, identity_id) on delete cascade,
      constraint room_administrator_revision_unique unique (tenant_id, room_id, revision)
    );
    create unique index if not exists room_administrator_active_identity_idx
      on room_administrator_assignments_v2 (tenant_id, room_id, identity_id) where revoked_at is null;
    create table if not exists room_identity_recoveries_v2 (
      tenant_id text not null, room_id text not null, recovery_id text not null,
      target_participant_id text not null, target_identity_id text,
      target_role text not null constraint recovery_v2_role check (target_role in ('host', 'owner')),
      expected_auth_epoch integer constraint recovery_v2_epoch check (expected_auth_epoch >= 1),
      expected_authority_revision integer not null constraint recovery_v2_revision check (expected_authority_revision >= 0),
      secret_hash text not null constraint recovery_v2_hash check (secret_hash ~ '^[a-f0-9]{64}$'), issued_by text not null,
      created_at timestamptz not null, expires_at timestamptz not null, consumed_at timestamptz,
      constraint recovery_v2_lifetime check (expires_at > created_at and expires_at <= created_at + interval '15 minutes'),
      constraint recovery_v2_target_epoch check ((target_identity_id is null) = (expected_auth_epoch is null)),
      constraint recovery_v2_pk primary key (tenant_id, room_id, recovery_id),
      constraint recovery_v2_room foreign key (tenant_id, room_id) references rooms(tenant_id, room_id) on delete cascade,
      constraint recovery_v2_target foreign key (tenant_id, room_id, target_identity_id) references room_identities_v2(tenant_id, room_id, identity_id) deferrable initially deferred
    );
    create table if not exists room_identity_pending_v2 (
      tenant_id text not null, room_id text not null, pending_id text not null,
      invite_id text not null, request_id text not null, participant_id text not null,
      display_name text not null, secret_hash text not null constraint pending_v2_hash check (secret_hash ~ '^[a-f0-9]{64}$'),
      created_at timestamptz not null, expires_at timestamptz not null, activated_at timestamptz,
      constraint pending_v2_lifetime check (expires_at > created_at and expires_at <= created_at + interval '15 minutes'),
      constraint pending_v2_pk primary key (tenant_id, room_id, pending_id),
      constraint pending_v2_participant unique (tenant_id, room_id, participant_id),
      constraint pending_v2_request_unique unique (tenant_id, room_id, request_id),
      constraint pending_v2_room foreign key (tenant_id, room_id) references rooms(tenant_id, room_id) on delete cascade,
      constraint pending_v2_invite foreign key (room_id, invite_id) references room_invites(room_id, invite_id) on delete cascade,
      constraint pending_v2_request foreign key (room_id, request_id) references room_waiting_requests(room_id, request_id) on delete cascade
    );
    do $migration$
    begin
      if not exists (select 1 from pg_attribute where attrelid='room_identity_authority_v2'::regclass and attname='lifecycle' and not attisdropped) then
        alter table room_identity_authority_v2 add column lifecycle jsonb;
        update room_identity_authority_v2 a set lifecycle=jsonb_build_object(
          ${Object.entries(identityLifecycle()).map(([key, value]) => `${literal(key)}, coalesce(nullif(r.session_control->${literal(key)}, 'null'::jsonb), ${literal(JSON.stringify(value))}::jsonb)`).join(",")}
        ) from rooms r where a.tenant_id=r.tenant_id and a.room_id=r.room_id;
        alter table room_identity_authority_v2 alter column lifecycle set not null;
        alter table room_identity_authority_v2 alter column lifecycle set default ${literal(JSON.stringify(identityLifecycle()))}::jsonb;
        alter table room_identity_authority_v2 add constraint authority_v2_lifecycle check (jsonb_typeof(lifecycle) = 'object');
      end if;
    end; $migration$;
    do $guard$
    declare guard record; function_oid oid; table_schema text;
    begin
      if not exists (select 1 from pg_index i where i.indexrelid=to_regclass('rooms_identity_scope_idx') and i.indrelid='rooms'::regclass
        and i.indisunique and i.indisvalid and i.indisready and i.indpred is null and i.indexprs is null and i.indnkeyatts=2
        and i.indkey[0]=(select attnum from pg_attribute where attrelid='rooms'::regclass and attname='tenant_id')
        and i.indkey[1]=(select attnum from pg_attribute where attrelid='rooms'::regclass and attname='room_id')) then
        raise exception 'room_identity_schema_mismatch';
      end if;
      for guard in select * from (values ${constraints.map(row => `(${row.map(literal).join(",")})`).join(",")}) as c(table_name,constraint_name,definition) loop
        if not exists (select 1 from pg_constraint c where c.conrelid=to_regclass(guard.table_name) and c.conname=guard.constraint_name
          and c.convalidated and pg_get_constraintdef(c.oid)=guard.definition) then
          raise exception 'room_identity_schema_mismatch';
        end if;
      end loop;
      for guard in select * from (values ${columns.map(row => `(${row.map(value => typeof value === "boolean" ? String(value) : literal(String(value))).join(",")})`).join(",")}) as a(table_name,column_name,type_name,not_null) loop
        if not exists (select 1 from pg_attribute a where a.attrelid=to_regclass(guard.table_name) and a.attname=guard.column_name
          and not a.attisdropped and a.atttypid=guard.type_name::regtype and a.attnotnull=guard.not_null and a.atttypmod=-1) then
          raise exception 'room_identity_schema_mismatch';
        end if;
      end loop;
      for guard in select * from (values ${guards.map(guard => `(${literal(guard.table)},${literal(guard.name)},${literal(guard.body)},${literal(guard.events)},${guard.triggerType})`).join(",")}) as g(table_name,function_name,body,events,trigger_type) loop
        if guard.function_name='vrata_identity_v2_room_boundary' and (select minimum_protocol from room_identity_protocol_policy where singleton=true) >= 2 then
          guard.body := ${literal(activatedIdentityRoomGuard)};
        end if;
        select n.nspname into table_schema from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.oid=to_regclass(guard.table_name);
        select p.oid into function_oid from pg_proc p join pg_namespace n on n.oid=p.pronamespace
          where n.nspname=table_schema and p.proname=guard.function_name and p.pronargs=0;
        if function_oid is null then
          execute format('create function %I.%I() returns trigger language plpgsql as %L', table_schema,guard.function_name,guard.body);
          function_oid := to_regprocedure(format('%I.%I()',table_schema,guard.function_name));
        elsif not exists (select 1 from pg_proc p join pg_language l on l.oid=p.prolang where p.oid=function_oid
          and p.prosrc=guard.body and p.prorettype='trigger'::regtype and l.lanname='plpgsql'
          and not p.prosecdef and not p.proleakproof and not p.proisstrict and p.provolatile='v' and p.proparallel='u' and p.proconfig is null) then
          raise exception 'room_identity_guard_mismatch';
        end if;
        if not exists (select 1 from pg_trigger where tgrelid=to_regclass(guard.table_name) and tgname=guard.function_name) then
          execute format('create trigger %I before %s on %I.%I for each %s execute function %I.%I()', guard.function_name,guard.events,table_schema,guard.table_name,case when guard.events='truncate' then 'statement' else 'row' end,table_schema,guard.function_name);
        elsif not exists (select 1 from pg_trigger where tgrelid=to_regclass(guard.table_name) and tgname=guard.function_name
          and tgfoid=function_oid and tgtype=guard.trigger_type and tgenabled='O' and tgqual is null and tgattr=''::int2vector and tgnargs=0) then
          raise exception 'room_identity_guard_mismatch';
        end if;
      end loop;
    end; $guard$;
  `);
}
