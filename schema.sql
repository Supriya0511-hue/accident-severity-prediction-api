-- =============================================================================
-- RoadWise AI - MySQL Database Schema (roadwise_db)
-- =============================================================================

CREATE DATABASE IF NOT EXISTS roadwise_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE roadwise_db;

CREATE TABLE IF NOT EXISTS officers (
    officer_id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    email VARCHAR(150) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    assigned_state VARCHAR(100) NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_officers_email (email)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS predictions (
    prediction_id INT AUTO_INCREMENT PRIMARY KEY,
    officer_id INT NOT NULL,
    state VARCHAR(100) NOT NULL,
    accident_date DATE NOT NULL,
    accident_time TIME NULL,
    latitude FLOAT NOT NULL,
    longitude FLOAT NOT NULL,
    weather VARCHAR(100) NOT NULL,
    road_feature VARCHAR(100) NOT NULL,
    predicted_severity INT NOT NULL,
    prob_severity_1 FLOAT NULL,
    prob_severity_2 FLOAT NULL,
    prob_severity_3 FLOAT NULL,
    prob_severity_4 FLOAT NULL,
    is_test BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_predictions_officer
        FOREIGN KEY (officer_id) REFERENCES officers(officer_id)
        ON DELETE CASCADE,
    INDEX idx_predictions_officer (officer_id),
    INDEX idx_predictions_state (state),
    INDEX idx_predictions_accident_date (accident_date),
    INDEX idx_predictions_severity (predicted_severity),
    INDEX idx_predictions_is_test (is_test),
    INDEX idx_predictions_officer_test_state (officer_id, is_test, state),
    INDEX idx_predictions_officer_date (officer_id, accident_date)
) ENGINE=InnoDB;
