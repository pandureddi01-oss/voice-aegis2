"""
Database Models for Separate Databases
BSE + RBI from PostgreSQL, SEBI from SQLite
"""
import os
from datetime import datetime

from dotenv import load_dotenv
from sqlalchemy import Column, Date, DateTime, Integer, String, Text, create_engine
from sqlalchemy.orm import declarative_base, sessionmaker

Base = declarative_base()

load_dotenv(os.path.join(os.path.dirname(__file__), "..", "..", "aegis_backend", ".env"))

# BSE Database Model
class BSENotification(Base):
    __tablename__ = "DailyLogs"

    SrNo = Column(Integer, primary_key=True)
    EntityName = Column(String(255))
    Link = Column(String(500))
    Nature = Column(String(100))
    Summary = Column(Text)
    Date = Column(Date)

# SEBI Database Model
class SEBINotification(Base):
    __tablename__ = "excel_summaries"
    
    id = Column(Integer, primary_key=True)
    date_key = Column(String(20))  # e.g. "01-09-2025"
    row_index = Column(Integer)
    pdf_link = Column(String(500))
    summary = Column(Text)
    inserted_at = Column(DateTime, default=datetime.utcnow)

# RBI Database Model
class RBINotification(Base):
    __tablename__ = "master_summaries"

    id = Column(Integer, primary_key=True)
    run_date = Column(String(50))
    pdf_link = Column(Text)
    summary = Column(Text)
    created_at = Column(DateTime)

def _pg_engine(database_name: str):
    return create_engine(
        f"postgresql+psycopg2://{os.getenv('POSTGRES_USER')}:{os.getenv('POSTGRES_PASSWORD')}"
        f"@{os.getenv('POSTGRES_HOST')}:{os.getenv('POSTGRES_PORT', '5432')}/{database_name}",
        pool_pre_ping=True,
        connect_args={"sslmode": os.getenv("POSTGRES_SSLMODE", "require")},
    )

def get_bse_engine():
    if os.getenv("POSTGRES_HOST"):
        return _pg_engine(os.getenv("POSTGRES_DATABASE_BSE"))
    else:
        db_path = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "database", "notifications.db"))
        return create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})

def get_sebi_engine():
    db_path = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "database", "sebi_excel_master.db"))
    return create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})

def get_rbi_engine():
    if os.getenv("POSTGRES_HOST"):
        return _pg_engine(os.getenv("POSTGRES_DATABASE_RBI"))
    else:
        db_path = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "database", "rbi.db"))
        return create_engine(f"sqlite:///{db_path}", connect_args={"check_same_thread": False})

def get_bse_session():
    return sessionmaker(autocommit=False, autoflush=False, bind=get_bse_engine())()

def get_sebi_session():
    return sessionmaker(autocommit=False, autoflush=False, bind=get_sebi_engine())()

def get_rbi_session():
    return sessionmaker(autocommit=False, autoflush=False, bind=get_rbi_engine())()
