-- Phase 311: persist the immutable AWS routing snapshot for each activation.
ALTER TABLE deployment_activations ADD COLUMN aws_routing_snapshot TEXT;
