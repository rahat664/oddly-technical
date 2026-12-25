        CREATE TABLE IF NOT EXISTS research_sources
        (
            id
            TEXT
            PRIMARY
            KEY,

            job_id
            TEXT
            NOT
            NULL,

            url
            TEXT
            NOT
            NULL,
            canonical_url
            TEXT,

            title
            TEXT,

            source_type
            TEXT
            NOT
            NULL
            DEFAULT
            'web',

            fetched_at
            TEXT,
            http_status
            INTEGER,

            content_text
            TEXT,
            content_sha256
            TEXT,

            status
            TEXT
            NOT
            NULL
            DEFAULT
            'pending'
            CHECK (
            status
            IN
        (
            'pending',
            'fetched',
            'failed',
            'rejected'
        )
            ),

            metadata_json TEXT,

            created_at TEXT NOT NULL
            DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY
        (
            job_id
        )
            REFERENCES jobs
        (
            id
        )
            ON DELETE CASCADE,
            UNIQUE
        (
            job_id,
            url
        )
            );

        CREATE TABLE IF NOT EXISTS research_claims
        (
            id
            TEXT
            PRIMARY
            KEY,

            job_id
            TEXT
            NOT
            NULL,
            source_id
            TEXT
            NOT
            NULL,

            claim_text
            TEXT
            NOT
            NULL,
            evidence_text
            TEXT
            NOT
            NULL,

            importance
            INTEGER
            NOT
            NULL
            CHECK
        (
            importance
            >=
            1
            AND
            importance
            <=
            5
        ),

            confidence INTEGER NOT NULL
            CHECK
        (
            confidence
            >=
            0
            AND
            confidence
            <=
            100
        ),

            evidence_verified INTEGER NOT NULL
            CHECK
        (
            evidence_verified
            IN
        (
            0,
            1
        )
            ),

            created_at TEXT NOT NULL
            DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY
        (
            job_id
        )
            REFERENCES jobs
        (
            id
        )
            ON DELETE CASCADE,
            FOREIGN KEY
        (
            source_id
        )
            REFERENCES research_sources
        (
            id
        )
            ON DELETE CASCADE
            );

