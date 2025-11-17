#!/bin/sh
# pg_dump wrapper script with DATABASE_URL parsing and atomic file writes

# Show help message
show_help() {
    cat <<EOF
Usage: pgdump.sh [OPTIONS] [pg_dump arguments...]

This script wraps pg_dump with enhanced features:
  - Parses DATABASE_URL and sets PG* environment variables if unset
  - Handles atomic file writes (creates .tmp file, then moves to final location)
  - Supports excluding table data via environment variable
  - Supports additional pg_dump arguments via environment variable

Environment Variables:
  DATABASE_URL              (required) PostgreSQL connection URL
  DATABASE_EXCLUDE_TABLE_DATA  Space or comma-separated list of tables to exclude data from
  PGDUMP_ARGS              Additional shell-quoted arguments to pass to pg_dump
  PGDUMP_BIN_PATH          Path to pg_dump executable (defaults to 'pg_dump')
  PGDUMP_DRY_RUN           If set to "1" or "true" (case-insensitive), print command and exit
  PGDUMP_INTERVAL           If set, run continuously with sleep interval (in seconds) between runs

Options:
  -f, --file FILE          Output file path (atomic write via .tmp file)
  -h, --help               Show this help message

All other arguments are passed through to pg_dump.

Examples:
  pgdump.sh -f /backup/dump.sql
  DATABASE_EXCLUDE_TABLE_DATA="public.users public.tokens" pgdump.sh -f /backup/dump.sql
  PGDUMP_DRY_RUN=1 pgdump.sh -f /backup/dump.sql --verbose
EOF
}

# Parse command line arguments
OUTPUT_FILE=""
HELP_REQUESTED=0

# Collect passthrough args in a list
PASSTHROUGH_COUNT=0

while [ $# -gt 0 ]; do
    case "$1" in
        -h|--help)
            HELP_REQUESTED=1
            shift
            ;;
        -f)
            if [ $# -lt 2 ]; then
                echo "Error: -f requires a file path" >&2
                exit 1
            fi
            OUTPUT_FILE="$2"
            shift 2
            ;;
        --file=*)
            # Handle --file=VALUE form
            OUTPUT_FILE="${1#--file=}"
            shift
            ;;
        --file)
            if [ $# -lt 2 ]; then
                echo "Error: --file requires a file path" >&2
                exit 1
            fi
            OUTPUT_FILE="$2"
            shift 2
            ;;
        *)
            # Store passthrough args
            eval "PASSTHROUGH_$PASSTHROUGH_COUNT=\"\$1\""
            PASSTHROUGH_COUNT=$((PASSTHROUGH_COUNT + 1))
            shift
            ;;
    esac
done

if [ "$HELP_REQUESTED" = "1" ]; then
    show_help
    exit 0
fi

# Validate interval requirements
if [ -n "$PGDUMP_INTERVAL" ] && [ -z "$OUTPUT_FILE" ]; then
    echo "Error: PGDUMP_INTERVAL requires specifying an output file with -f/--file." >&2
    exit 1
fi

# Parse DATABASE_URL if provided
if [ -n "$DATABASE_URL" ]; then
    # Extract components from postgres://user:pass@host:port/dbname?query
    # Using awk for POSIX compatibility
    DB_SCHEME=$(echo "$DATABASE_URL" | awk -F'://' '{print $1}')
    
    if [ "$DB_SCHEME" != "postgres" ] && [ "$DB_SCHEME" != "postgresql" ]; then
        echo "Error: DATABASE_URL must be a postgres:// URL" >&2
        exit 1
    fi
    
    # Remove scheme
    DB_REST=$(echo "$DATABASE_URL" | sed 's|^[^:]*://||')
    
    # Extract user:pass@host:port/dbname?query
    # Split at @ to get auth and host parts
    DB_AUTH=$(echo "$DB_REST" | awk -F'@' '{print $1}')
    DB_HOSTPART=$(echo "$DB_REST" | awk -F'@' '{if(NF>1)print $2; else print $1}')
    
    # Check if we have auth info (user:pass before @)
    # If DB_AUTH != DB_HOSTPART, we have an @ separator
    HAS_AUTH=0
    if [ "$DB_AUTH" != "$DB_HOSTPART" ]; then
        HAS_AUTH=1
    fi
    
    # Parse user:password if we have auth
    if [ "$HAS_AUTH" = "1" ] && [ -n "$DB_AUTH" ]; then
        DB_USER=$(echo "$DB_AUTH" | awk -F':' '{print $1}')
        DB_PASS=$(echo "$DB_AUTH" | awk -F':' '{for(i=2;i<=NF;i++){if(i>2)printf":";printf"%s",$i}}')
        # URL decode user (basic)
        DB_USER=$(printf '%s\n' "$DB_USER" | sed "s|%40|@|g; s|%3A|:|g")
    fi
    
    # Parse host:port/dbname?query
    if [ -n "$DB_HOSTPART" ]; then
        # Remove query string
        DB_HOSTDB=$(echo "$DB_HOSTPART" | awk -F'?' '{print $1}')
        # Split host:port and dbname
        DB_HOSTPORT=$(echo "$DB_HOSTDB" | awk -F'/' '{print $1}')
        DB_NAME=$(echo "$DB_HOSTDB" | awk -F'/' '{if(NF>1)print $2; else print ""}')
        
        # Split host and port
        DB_HOST=$(echo "$DB_HOSTPORT" | awk -F':' '{print $1}')
        DB_PORT=$(echo "$DB_HOSTPORT" | awk -F':' '{if(NF>1)print $2; else print ""}')
    fi
    
    # URL decode password (basic)
    if [ -n "$DB_PASS" ]; then
        DB_PASS=$(printf '%s\n' "$DB_PASS" | sed "s|%40|@|g; s|%3A|:|g; s|%2F|/|g; s|%3F|?|g; s|%23|#|g; s|%25|%|g")
    fi
    
    # Set PG* environment variables only if unset
    if [ -z "$PGHOST" ] && [ -n "$DB_HOST" ]; then
        export PGHOST="$DB_HOST"
    fi
    if [ -z "$PGPORT" ] && [ -n "$DB_PORT" ]; then
        export PGPORT="$DB_PORT"
    fi
    if [ -z "$PGUSER" ] && [ -n "$DB_USER" ]; then
        export PGUSER="$DB_USER"
    fi
    if [ -z "$PGDATABASE" ] && [ -n "$DB_NAME" ]; then
        export PGDATABASE="$DB_NAME"
    fi
    if [ -z "$PGPASSWORD" ] && [ -n "$DB_PASS" ]; then
        export PGPASSWORD="$DB_PASS"
    fi
fi

# Build pg_dump command
PGDUMP_CMD="${PGDUMP_BIN_PATH:-pg_dump}"

# Check for dry run
DRY_RUN=0
if [ -n "$PGDUMP_DRY_RUN" ]; then
    DRY_RUN_VAL=$(echo "$PGDUMP_DRY_RUN" | tr '[:upper:]' '[:lower:]')
    if [ "$DRY_RUN_VAL" = "1" ] || [ "$DRY_RUN_VAL" = "true" ]; then
        DRY_RUN=1
    fi
fi

# Signal handling for graceful shutdown with final dump
SIGNALED=0
PGDUMP_PID=""

# Signal handler function
handle_signal() {
    SIGNALED=1
    if [ -n "$PGDUMP_PID" ]; then
        # pg_dump is running - wait for it to finish
        echo "[INFO] Received termination signal, waiting for pg_dump to finish..." >&2
        wait "$PGDUMP_PID" 2>/dev/null || true
        PGDUMP_PID=""
    fi
}

# Set up signal handlers
trap handle_signal TERM INT

# Function to build and print/execute command
run_dump() {
    # Build command arguments
    CMD_ARGS=""
    
    # Add exclude-table-data flags from DATABASE_EXCLUDE_TABLE_DATA
    if [ -n "$DATABASE_EXCLUDE_TABLE_DATA" ]; then
        # Split by whitespace or comma
        IFS=' ,'
        for table in $DATABASE_EXCLUDE_TABLE_DATA; do
            if [ -n "$table" ]; then
                CMD_ARGS="$CMD_ARGS --exclude-table-data=$table"
            fi
        done
        unset IFS
    fi
    
    # Add PGDUMP_ARGS if set (they should already be shell-quoted)
    if [ -n "$PGDUMP_ARGS" ]; then
        CMD_ARGS="$CMD_ARGS $PGDUMP_ARGS"
    fi
    
    # Handle output file for atomic write
    TEMP_FILE=""
    if [ -n "$OUTPUT_FILE" ]; then
        # Create directory if it doesn't exist
        OUTPUT_DIR=$(dirname "$OUTPUT_FILE")
        mkdir -p "$OUTPUT_DIR"
        # Create temp file in same directory
        TEMP_FILE="${OUTPUT_FILE}.tmp"
        CMD_ARGS="$CMD_ARGS -f \"$TEMP_FILE\""
    fi
    
    # Add passthrough args
    i=0
    while [ $i -lt $PASSTHROUGH_COUNT ]; do
        eval "arg=\"\$PASSTHROUGH_$i\""
        # Skip -f and --file from passthrough if we already handled OUTPUT_FILE
        if [ -n "$OUTPUT_FILE" ] && ([ "$arg" = "-f" ] || [ "$arg" = "--file" ]); then
            # Skip the value after -f/--file too
            i=$((i + 1))
        else
            CMD_ARGS="$CMD_ARGS \"$arg\""
        fi
        i=$((i + 1))
    done
    
    # Build full command for dry-run display
    if [ "$DRY_RUN" = "1" ]; then
        FULL_CMD="$PGDUMP_CMD"
        eval "set -- $CMD_ARGS"
        for arg in "$@"; do
            FULL_CMD="$FULL_CMD $(printf '%q' "$arg")"
        done
        echo "$FULL_CMD"
        return 0
    fi
    
    # Execute the command
    EXIT_CODE=0
    # Run in background to track PID for signal handling
    eval "$PGDUMP_CMD $CMD_ARGS" &
    PGDUMP_PID=$!
    wait "$PGDUMP_PID" 2>/dev/null || EXIT_CODE=$?
    PGDUMP_PID=""
    
    # If successful and we have a temp file, move it to final location
    if [ $EXIT_CODE -eq 0 ] && [ -n "$TEMP_FILE" ] && [ -f "$TEMP_FILE" ]; then
        mv "$TEMP_FILE" "$OUTPUT_FILE"
    elif [ $EXIT_CODE -ne 0 ] && [ -n "$TEMP_FILE" ] && [ -f "$TEMP_FILE" ]; then
        rm -f "$TEMP_FILE"
    fi
    
    return $EXIT_CODE
}

# Check for interval mode
if [ -n "$PGDUMP_INTERVAL" ]; then
    # Continuous mode - don't exit on errors
    while [ "$SIGNALED" = "0" ]; do
        if run_dump; then
            echo "[SUCCESS] pg_dump completed" >&2
        else
            echo "[ERROR] pg_dump failed, will retry after ${PGDUMP_INTERVAL}s" >&2
        fi
        # Sleep in small increments to check for signals
        if [ "$SIGNALED" = "0" ]; then
            sleep "$PGDUMP_INTERVAL" &
            SLEEP_PID=$!
            wait "$SLEEP_PID" 2>/dev/null || true
        fi
    done
    # Signal received - do final dump
    if [ "$SIGNALED" = "1" ]; then
        echo "[INFO] Performing final dump before exit..." >&2
        run_dump || true
    fi
else
    # Single run mode
    run_dump
    # If signaled during single run, the signal handler already waited for pg_dump
    # No need for additional final dump in single-run mode
fi
