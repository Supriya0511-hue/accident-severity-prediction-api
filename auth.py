import os
from datetime import datetime, timedelta, timezone
from typing import Optional

import bcrypt
import jwt
from dotenv import load_dotenv
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from database import get_db
from models import Officer

load_dotenv()

JWT_ALGORITHM = "HS256"
JWT_EXPIRE_MINUTES = int(os.getenv("JWT_EXPIRE_MINUTES", "480"))

security_scheme = HTTPBearer(auto_error=False)


def get_jwt_secret() -> str:
    secret = os.getenv("JWT_SECRET_KEY", "").strip()
    if not secret:
        raise RuntimeError(
            "JWT_SECRET_KEY environment variable is not set. "
            "Configure JWT_SECRET_KEY in your .env file or Render environment variables."
        )
    return secret


def hash_password(plain_password: str) -> str:
    password_bytes = plain_password.encode("utf-8")
    salt = bcrypt.gensalt(rounds=12)
    return bcrypt.hashpw(password_bytes, salt).decode("utf-8")


def verify_password(plain_password: str, password_hash: str) -> bool:
    try:
        return bcrypt.checkpw(
            plain_password.encode("utf-8"),
            password_hash.encode("utf-8"),
        )
    except Exception:
        return False


def create_access_token(officer: Officer) -> str:
    secret = get_jwt_secret()
    now = datetime.now(timezone.utc)
    expire = now + timedelta(minutes=JWT_EXPIRE_MINUTES)
    payload = {
        "sub": str(officer.officer_id),
        "email": officer.email,
        "assigned_state": officer.assigned_state,
        "iat": int(now.timestamp()),
        "exp": int(expire.timestamp()),
    }
    return jwt.encode(payload, secret, algorithm=JWT_ALGORITHM)


def decode_access_token(token: str) -> dict:
    secret = get_jwt_secret()
    try:
        return jwt.decode(token, secret, algorithms=[JWT_ALGORITHM])
    except jwt.ExpiredSignatureError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Session expired. Please log in again.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    except jwt.InvalidTokenError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid authentication token.",
            headers={"WWW-Authenticate": "Bearer"},
        )


def get_current_officer(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_scheme),
    db: Session = Depends(get_db),
) -> Officer:
    if credentials is None or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required. Please log in with officer credentials.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    payload = decode_access_token(credentials.credentials)
    officer_id_raw = payload.get("sub")
    if not officer_id_raw:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid authentication token payload.",
        )

    try:
        officer_id = int(officer_id_raw)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid officer identifier in token.",
        )

    officer = db.query(Officer).filter(Officer.officer_id == officer_id).first()
    if officer is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authenticated officer account not found.",
        )

    return officer


def seed_preassigned_officers(db: Session) -> int:
    """
    Safely seed the three preassigned police officer accounts from environment
    variables. Skips any slot that is unconfigured or already exists.
    Never invents officer credentials in source code.
    """
    seeded_count = 0
    existing_count = db.query(Officer).count()

    for idx in (1, 2, 3):
        name = os.getenv(f"OFFICER_{idx}_NAME", "").strip()
        email = os.getenv(f"OFFICER_{idx}_EMAIL", "").strip().lower()
        password = os.getenv(f"OFFICER_{idx}_PASSWORD", "")
        assigned_state = os.getenv(f"OFFICER_{idx}_STATE", "").strip()

        if not (name and email and password):
            continue
        # assigned_state is optional — officers can view all states
        if not assigned_state:
            assigned_state = "All"

        # Ignore unedited placeholder values
        if "example.com" in email or password.startswith("CHANGE_ME"):
            continue

        existing = db.query(Officer).filter(Officer.email == email).first()
        if existing:
            continue

        if existing_count + seeded_count >= 3:
            break

        officer = Officer(
            name=name,
            email=email,
            password_hash=hash_password(password),
            assigned_state=assigned_state,
        )
        db.add(officer)
        seeded_count += 1

    if seeded_count > 0:
        db.commit()

    return seeded_count
