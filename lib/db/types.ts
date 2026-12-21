/** Hand-maintained to match db/migrations. SQL is the source of truth. */
import type { ColumnType, Generated } from 'kysely';
import type {
    AccessMethod, ActivityReason, ActivityType, DeliveryKind, IdentifierType, RecipientKind,
} from '../types';

type Timestamp = ColumnType<string, string | Date, string | Date>;
// Generated around Timestamp nests two ColumnTypes, which Kysely does not unwrap
type GeneratedTimestamp = ColumnType<string, string | Date | undefined, string | Date>;
type NullableTimestamp = ColumnType<string | null, string | Date | null | undefined, string | Date | null>;

export interface Database {
    users: {
        id: Generated<string>;
        email: string;
        password_hash: string;
        role: Generated<'owner'>;
        totp_secret_enc: string | null;
        totp_enabled_at: NullableTimestamp;
        created_at: GeneratedTimestamp;
        updated_at: GeneratedTimestamp;
        last_sign_in_at: NullableTimestamp;
    };
    user_sessions: {
        id: Generated<string>;
        user_id: string;
        token_hash: string;
        two_factor_at: NullableTimestamp;
        created_at: GeneratedTimestamp;
        last_seen_at: GeneratedTimestamp;
        expires_at: Timestamp;
        ip: string | null;
        user_agent: string | null;
    };
    auth_tokens: {
        id: Generated<string>;
        user_id: string;
        purpose: 'password_reset';
        token_hash: string;
        expires_at: Timestamp;
        used_at: NullableTimestamp;
    };
    activity: {
        id: Generated<string>;
        owner_id: string;
        delivery_id: string | null;
        recipient_id: string | null;
        file_id: string | null;
        type: ActivityType;
        reason: ActivityReason | null;
        actor: string | null;
        ip: string | null;
        user_agent: string | null;
        request_id: string | null;
        notified_at: NullableTimestamp;
        legacy_log_id: string | null;
        created_at: GeneratedTimestamp;
    };
    deliveries: {
        id: Generated<string>;
        owner_id: string;
        short_code: string;
        kind: Generated<DeliveryKind>;
        title: string;
        message: string | null;
        request_folder_id: string | null;
        request_max_files: number | null;
        request_max_file_mb: number | null;
        created_at: GeneratedTimestamp;
        updated_at: GeneratedTimestamp;
        deleted_at: NullableTimestamp;
    };
    delivery_files: {
        delivery_id: string;
        file_id: string;
        position: Generated<number>;
        created_at: GeneratedTimestamp;
    };
    delivery_recipients: {
        id: Generated<string>;
        delivery_id: string;
        kind: Generated<RecipientKind>;
        identifier: string | null;
        identifier_type: IdentifierType | null;
        method: AccessMethod;
        password_hash: string | null;
        ends_at: NullableTimestamp;
        download_limit: number | null;
        download_count: Generated<number>;
        open_count: Generated<number>;
        last_opened_at: NullableTimestamp;
        session_token_hash: string | null;
        session_expires_at: NullableTimestamp;
        removed_at: NullableTimestamp;
        ending_notice_sent_at: NullableTimestamp;
        legacy_access_id: string | null;
        created_at: GeneratedTimestamp;
        updated_at: GeneratedTimestamp;
    };
    delivery_sessions: {
        id: Generated<string>;
        recipient_id: string;
        token_hash: string;
        expires_at: Timestamp;
        created_at: GeneratedTimestamp;
    };
    files: {
        id: Generated<string>;
        filename: string;
        original_filename: string;
        file_path: string;
        file_size: number;
        mime_type: string;
        short_code: string | null;
        uploaded_by: string;
        created_at: GeneratedTimestamp;
        updated_at: GeneratedTimestamp;
        expires_at: NullableTimestamp;
        deleted_at: NullableTimestamp;
        folder_id: string | null;
        received_via_delivery_id: string | null;
        received_from_recipient_id: string | null;
    };
    folders: {
        id: Generated<string>;
        name: string;
        parent_id: string | null;
        uploaded_by: string;
        created_at: GeneratedTimestamp;
        updated_at: GeneratedTimestamp;
        deleted_at: NullableTimestamp;
    };
    owner_settings: {
        owner_id: string;
        display_name: string | null;
        organization: string | null;
        logo_path: string | null;
        recipient_message: string | null;
        default_method: Generated<AccessMethod>;
        default_ends_in_days: number | null;
        default_download_limit: number | null;
        notify_opened: Generated<boolean>;
        notify_downloaded: Generated<boolean>;
        notify_denied: Generated<boolean>;
        notify_uploaded: Generated<boolean>;
        homepage: Generated<'landing' | 'branded'>;
        created_at: GeneratedTimestamp;
        updated_at: GeneratedTimestamp;
    };
    verification_codes: {
        id: Generated<string>;
        recipient_id: string;
        code_hash: string;
        expires_at: Timestamp;
        attempts: Generated<number>;
        consumed_at: NullableTimestamp;
        created_at: GeneratedTimestamp;
    };
}
