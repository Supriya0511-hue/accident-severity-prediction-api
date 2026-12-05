from sqlalchemy import (
    Boolean,
    Column,
    Date,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Time,
    TIMESTAMP,
    func,
)
from sqlalchemy.orm import relationship

from database import Base


class Officer(Base):
    __tablename__ = "officers"

    officer_id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(100), nullable=False)
    email = Column(String(150), unique=True, nullable=False, index=True)
    password_hash = Column(String(255), nullable=False)
    assigned_state = Column(String(100), nullable=False)
    created_at = Column(TIMESTAMP, server_default=func.now(), nullable=False)

    predictions = relationship(
        "Prediction",
        back_populates="officer",
        cascade="all, delete-orphan",
    )


class Prediction(Base):
    __tablename__ = "predictions"

    prediction_id = Column(Integer, primary_key=True, autoincrement=True)
    officer_id = Column(
        Integer,
        ForeignKey("officers.officer_id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    state = Column(String(100), nullable=False, index=True)
    accident_date = Column(Date, nullable=False, index=True)
    accident_time = Column(Time, nullable=True)
    latitude = Column(Float, nullable=False)
    longitude = Column(Float, nullable=False)
    weather = Column(String(100), nullable=False)
    road_feature = Column(String(100), nullable=False)
    predicted_severity = Column(Integer, nullable=False, index=True)
    prob_severity_1 = Column(Float, nullable=True)
    prob_severity_2 = Column(Float, nullable=True)
    prob_severity_3 = Column(Float, nullable=True)
    prob_severity_4 = Column(Float, nullable=True)
    is_test = Column(Boolean, default=False, nullable=False, index=True)
    is_archived = Column(Boolean, default=False, nullable=False, index=True)
    created_at = Column(TIMESTAMP, server_default=func.now(), nullable=False)

    officer = relationship("Officer", back_populates="predictions")

    __table_args__ = (
        Index("idx_predictions_officer_test_state", "officer_id", "is_test", "state"),
        Index("idx_predictions_officer_date", "officer_id", "accident_date"),
        Index("idx_predictions_officer_archived", "officer_id", "is_test", "is_archived"),
    )
