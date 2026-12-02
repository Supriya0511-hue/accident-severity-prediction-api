"""
One-time safe database initialization & officer seeding script for RoadWise AI.
Usage:
    python init_db.py
Ensure .env is configured with your MySQL credentials and OFFICER_1/2/3 variables.
"""

from database import Base, SessionLocal, engine
from auth import seed_preassigned_officers
import models  # noqa: F401 - ensures SQLAlchemy models are registered


def main():
    print("[RoadWise AI] Creating MySQL tables in roadwise_db if they do not exist...")
    Base.metadata.create_all(bind=engine)
    print("[RoadWise AI] Tables verified/created.")

    db = SessionLocal()
    try:
        count = seed_preassigned_officers(db)
        total = db.query(models.Officer).count()
        print(f"[RoadWise AI] Seeded {count} new officer account(s). Total officers in DB: {total}")
        if total == 0:
            print(
                "[RoadWise AI] NOTE: No officer accounts were seeded yet. "
                "Fill in OFFICER_1_*, OFFICER_2_*, OFFICER_3_* in .env and re-run python init_db.py."
            )
    finally:
        db.close()


if __name__ == "__main__":
    main()
