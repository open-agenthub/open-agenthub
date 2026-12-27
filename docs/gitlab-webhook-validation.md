GitLab merge requests require a positive integer iid. Ignore malformed events because substituting zero would route work without a valid merge request and reading a string as a number throws.
